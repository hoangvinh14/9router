import { settleOAuthErrorUsage } from './terminal-cost.js';
import { randomUUID } from 'node:crypto';
import { prepareAccountedDirectPost } from '../../../open-sse/utils/proxyFetch.js';
import { unavailable } from './attempt-payload.js';
import { openaiToOpenAIResponsesRequest } from '../../../open-sse/translator/request/openai-responses.js';
import { codexFastReferenceKey, codexRequestPriceKey } from '../pricing/constants.js';
import { responsesTokenUsage } from './responses-usage.js';
import { normalizeResponsesInput } from '../../../open-sse/translator/formats/responsesApi.js';
import { fetchImageAsBase64 } from '../../../open-sse/translator/concerns/image.js';
import { budgetInstant } from './budget-windows.js';
import { estimateInputTokens } from '../../../open-sse/utils/usageTracking.js';
import { codexAccountId, selectedAccountProxy } from './node-anthropic-account.js';
import { isCodexResponsesLiteModel } from '../../../open-sse/providers/registry/codex.js';

const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
const fields = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice', 'stream', 'store',
  'reasoning', 'include', 'prompt_cache_key', 'client_metadata', 'text', 'parallel_tool_calls', 'service_tier']);
const liteHeader = 'x-openai-internal-codex-responses-lite';
const itemTypes = new Set(['message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output',
  'compaction', 'context_compaction', 'compaction_summary', 'compaction_trigger', 'configuration_update',
  'tool_search_call', 'tool_search_output', 'web_search_call']);

const chatFields = new Set(['model', 'messages', 'stream', 'reasoning_effort', 'tools', 'prompt_cache_key', 'stream_options', 'service_tier']);
const plainText = content => typeof content === 'string' || (Array.isArray(content) && content.length > 0 &&
  content.every(block => block?.type === 'text' && typeof block.text === 'string' &&
    Object.keys(block).every(key => key === 'type' || key === 'text')));
const functionName = name => typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name);
const isClientTool = tool => tool && (['function', 'custom'].includes(tool.type) ||
  tool.type === 'tool_search' && tool.execution === 'client');
const validTool = tool => isClientTool(tool) || tool?.type === 'namespace' &&
  Array.isArray(tool.tools) && tool.tools.every(isClientTool);
const litePrefixFields = new Set(['type', 'id', 'role', 'tools']);
const agentMessageFields = new Set(['type', 'id', 'author', 'recipient', 'content']);
const compactTypes = new Set(['compaction', 'context_compaction', 'compaction_summary']);
const inlineImage = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
const inlineFile = /^data:(?:application\/pdf|text\/(?:plain|markdown|csv));base64,[A-Za-z0-9+/]+={0,2}$/i;
const localFeatureError = (feature, message) => Object.assign(new Error(message), { code: 'codex_budget_input', feature });

function validateTool(tool) {
  if (['web_search', 'web_search_preview'].includes(tool?.type)) {
    throw localFeatureError('web_search', 'Codex hosted web search is unavailable with Budget because its per-call charge is not configured.');
  }
  if (tool?.type === 'namespace' && Array.isArray(tool.tools)) {
    for (const member of tool.tools) validateTool(member);
  }
  if (!validTool(tool)) throw localFeatureError('tool', 'This Codex tool type or execution mode is unsupported with Budget.');
}

function isRemoteImage(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validMediaBlock(block, allowRemote) {
  if (block?.type === 'input_audio') {
    throw localFeatureError('input_audio', 'The selected Codex OAuth endpoint does not accept audio input.');
  }
  if (block?.type === 'input_file' || block?.type === 'input_image') {
    if (Object.hasOwn(block, 'file_id')) {
      throw localFeatureError('file_id', 'File IDs cannot be resolved for the selected Codex OAuth account. Attach the file inline.');
    }
    if (block.type === 'input_file') {
      if (typeof block.file_data === 'string' && inlineFile.test(block.file_data) &&
          typeof block.filename === 'string' && block.filename && !Object.hasOwn(block, 'file_url')) return true;
      throw localFeatureError('input_file', 'Codex Budget requires an inline base64 PDF or text file with a filename.');
    }
    if (typeof block.image_url === 'string' && (inlineImage.test(block.image_url) || allowRemote && isRemoteImage(block.image_url)) &&
        (block.detail === undefined || ['auto', 'low', 'high', 'original'].includes(block.detail)) &&
        Object.keys(block).every(key => ['type', 'image_url', 'detail'].includes(key))) return true;
    throw localFeatureError('input_image', 'Codex requires an inline PNG, JPEG, WebP, GIF or a public image URL.');
  }
  return false;
}

function validAgentMessageBlock(block) {
  if (block?.type === 'input_text') {
    return typeof block.text === 'string' && Object.keys(block).every(key => key === 'type' || key === 'text');
  }
  if (block?.type === 'encrypted_content') {
    return typeof block.encrypted_content === 'string' && block.encrypted_content.length > 0 &&
      Object.keys(block).every(key => key === 'type' || key === 'encrypted_content');
  }
  return false;
}

function validCodexInputItem(item, responsesLite, allowRemote) {
  if (!item) return false;
  if (item.type === 'additional_tools') {
    if (!responsesLite || item.role !== 'developer' || !Object.keys(item).every(key => litePrefixFields.has(key)) ||
        (item.id !== undefined && typeof item.id !== 'string') || !Array.isArray(item.tools)) return false;
    item.tools.forEach(validateTool);
    return true;
  }
  if (item.type === 'agent_message') {
    return Object.keys(item).every(key => agentMessageFields.has(key)) &&
      (item.id === undefined || typeof item.id === 'string') &&
      typeof item.author === 'string' && item.author.length > 0 &&
      typeof item.recipient === 'string' && item.recipient.length > 0 &&
      Array.isArray(item.content) && item.content.length > 0 &&
      item.content.every(validAgentMessageBlock);
  }
  const type = item.type ?? (item.role && 'message');
  if (!itemTypes.has(type)) return false;
  if (compactTypes.has(type)) return typeof item.encrypted_content === 'string' && item.encrypted_content.length > 0;
  if (type === 'compaction_trigger') return Object.keys(item).length === 1;
  if (type === 'configuration_update') return item.reasoning && typeof item.reasoning === 'object' && !Array.isArray(item.reasoning);
  if (type === 'tool_search_output') {
    if (!Array.isArray(item.tools) || item.execution !== 'client') return false;
    item.tools.forEach(validateTool);
  }
  if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    if (Array.isArray(item.output) && !item.output.every(block => block &&
      (['input_text', 'encrypted_content'].includes(block.type) || validMediaBlock(block, allowRemote)))) return false;
  }
  return !Array.isArray(item.content) || item.content.every(block =>
    block && (['input_text', 'output_text', 'refusal'].includes(block.type) ||
      type === 'message' && item.role === 'user' && validMediaBlock(block, allowRemote)));
}

function estimateCodexInput(body) {
  if (!Array.isArray(body.input)) return estimateInputTokens(body);
  // The base64 payload and opaque checkpoint are not measures of upstream tokens.
  const hasOpaqueInput = body.input.some(item => compactTypes.has(item.type) ||
    [item.content, item.output].some(parts => Array.isArray(parts) && parts.some(block =>
      ['input_image', 'input_file', 'input_audio', 'encrypted_content'].includes(block?.type))));
  if (hasOpaqueInput) return 0;
  const input = body.input.map(item => {
    const { encrypted_content, ...visible } = item;
    return visible;
  });
  return estimateInputTokens({ ...body, input });
}

async function inlineRemoteImages(body, signal) {
  if (!Array.isArray(body.input)) return body;
  for (const item of body.input) {
    for (const blocks of [item.content, item.output]) {
      if (!Array.isArray(blocks)) continue;
      for (const part of blocks) {
        if (part?.type !== 'input_image' || !isRemoteImage(part.image_url)) continue;
        const inline = await fetchImageAsBase64(part.image_url, { signal, timeoutMs: 15000 });
        if (!inline) throw localFeatureError('input_image', 'Codex could not load the image URL. Attach a supported image inline.');
        part.image_url = inline.url;
      }
    }
  }
  return body;
}

function chatInput(model, body) {
  // Accept Pi's Chat client hints before translating to Codex OAuth.
  const { max_tokens: maxTokens, prompt_cache_retention: cacheRetention, ...request } = body;
  if ((maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 1)) ||
      (cacheRetention !== undefined && cacheRetention !== '24h') ||
      Object.keys(request).some(key => !chatFields.has(key)) ||
      (body.stream !== undefined && typeof body.stream !== 'boolean') ||
      (body.stream_options !== undefined && (body.stream !== true || !body.stream_options ||
        Object.keys(body.stream_options).length !== 1 || typeof body.stream_options.include_usage !== 'boolean')) ||
      !Array.isArray(body.messages) || !body.messages.length) throw unavailable();
  let instructions = false;
  for (const [index, message] of body.messages.entries()) {
    if (!message || !['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role) ||
        Object.keys(message).some(key => !['role', 'content',
          ...(message.role === 'assistant' ? ['tool_calls', 'reasoning_content', 'reasoning_encrypted_content'] : []),
          ...(message.role === 'tool' ? ['tool_call_id'] : [])].includes(key))) throw unavailable();
    if (message.role === 'system' || message.role === 'developer') {
      if (instructions || index !== 0) throw unavailable();
      instructions = true;
    }
    if (message.role === 'tool' && (typeof message.tool_call_id !== 'string' ||
        !message.tool_call_id || message.tool_call_id.length > 64 || typeof message.content !== 'string')) throw unavailable();
    const calls = message.tool_calls;
    if (calls !== undefined && (!Array.isArray(calls) || !calls.length || calls.some(call =>
      call?.type !== 'function' || typeof call.id !== 'string' || !call.id || call.id.length > 64 ||
      !functionName(call.function?.name) || typeof call.function.arguments !== 'string'))) throw unavailable();
    if (!plainText(message.content) && !(calls?.length && message.content == null)) throw unavailable();
    for (const field of ['reasoning_content', 'reasoning_encrypted_content']) {
      if (message[field] !== undefined && typeof message[field] !== 'string') throw unavailable();
    }
  }
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some(tool =>
    tool?.type !== 'function' || !functionName(tool.function?.name)))) throw unavailable();
  return openaiToOpenAIResponsesRequest(model, request, true);
}

function messagesInput(model, body) {
  const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).every(key => keys.includes(key));
  if (!only(body, ['model', 'messages', 'max_tokens', 'stream', 'system', 'tools']) ||
      !Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1 ||
      (body.stream !== undefined && typeof body.stream !== 'boolean') ||
      !Array.isArray(body.messages) || !body.messages.length) throw unavailable();
  const input = [];
  for (const msg of body.messages) {
    if (!only(msg, ['role', 'content']) || !['user', 'assistant'].includes(msg.role)) throw unavailable();
    const blocks = typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : msg.content;
    if (!Array.isArray(blocks) || !blocks.length) throw unavailable();
    for (const block of blocks) {
      if (only(block, ['type','text']) && block.type === 'text' && typeof block.text === 'string') {
        input.push({ role: msg.role, content: block.text });
      } else if (msg.role === 'assistant' && only(block, ['type','id','name','input']) &&
          block.type === 'tool_use' && typeof block.id === 'string' && block.id && functionName(block.name) &&
          block.input && typeof block.input === 'object' && !Array.isArray(block.input)) {
        input.push({ type:'function_call', call_id:block.id, name:block.name, arguments:JSON.stringify(block.input) });
      } else if (msg.role === 'user' && only(block, ['type','tool_use_id','content','is_error']) &&
          block.type === 'tool_result' && (block.is_error === undefined || block.is_error === false) &&
          typeof block.tool_use_id === 'string' && block.tool_use_id && typeof block.content === 'string') {
        input.push({ type:'function_call_output', call_id:block.tool_use_id, output:block.content });
      } else throw unavailable();
    }
  }
  const result = { model, input, stream:true };
  if (body.system !== undefined) {
    if (!plainText(body.system)) throw unavailable();
    result.instructions = typeof body.system === 'string' ? body.system : body.system.map(b => b.text).join('\n');
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) throw unavailable();
    result.tools = body.tools.map(tool => {
      if (!only(tool, ['name','description','input_schema']) || !functionName(tool.name) ||
          (tool.description !== undefined && typeof tool.description !== 'string') ||
          tool.input_schema?.type !== 'object') throw unavailable();
      return { type:'function', name:tool.name, description:tool.description, parameters:tool.input_schema };
    });
  }
  return result;
}

export function createCodexDispatchContext({ identity, routeProof, credentials, profile, model = profile.model, endpoint: ingress, body, clock }) {
  const { connectionId, accessToken, providerSpecificData } = credentials;
  const accountId = codexAccountId(providerSpecificData);
  const priceBasis = codexRequestPriceKey(model, body?.service_tier);
  const expectedWireTier = priceBasis === codexFastReferenceKey(model) ? 'priority' : undefined;
  const responsesLite = isCodexResponsesLiteModel(model);
  const compact = ingress === '/v1/responses/compact';
  const selectedProxy = selectedAccountProxy(providerSpecificData);
  if (profile.provider !== 'codex' || profile.auth !== 'oauth' || profile.producerAdmitted !== true ||
      profile.connectionId !== connectionId || profile.accountId !== accountId || credentials.authType !== 'oauth' || credentials.apiKey ||
      !priceBasis || !accessToken || !accountId || !routeProof) throw unavailable();
  let validated = false;
  let prepared = false;

  function validate(body, allowRemote = false) {
    if (!body || codexRequestPriceKey(model, body.service_tier) !== priceBasis || Object.keys(body).some(key => !fields.has(key)) || body.stream !== true ||
        (body.client_metadata !== undefined && (!body.client_metadata || typeof body.client_metadata !== 'object' ||
          Array.isArray(body.client_metadata) || Object.values(body.client_metadata).some(value => typeof value !== 'string'))) ||
        (body.store !== undefined && body.store !== false) ||
        (body.include !== undefined && !(Array.isArray(body.include) && body.include.length === 1 &&
          body.include[0] === 'reasoning.encrypted_content')) ||
        !(typeof body.input === 'string' && body.input.trim() || Array.isArray(body.input) && body.input.length &&
          body.input.every(item => validCodexInputItem(item, responsesLite, allowRemote)))) {
      throw localFeatureError('request_shape', 'Invalid or unsupported Codex Responses request with Budget.');
    }
    if (body.tools !== undefined && !(responsesLite && body.tools === null)) {
      if (!Array.isArray(body.tools)) throw localFeatureError('tools', 'Codex tools must be an array.');
      body.tools.forEach(validateTool);
    }
    if (Array.isArray(body.input)) {
      const trigger = body.input.findIndex(item => item.type === 'compaction_trigger');
      if (trigger >= 0 && trigger !== body.input.length - 1) {
        throw localFeatureError('compaction_trigger', 'The Codex compaction trigger must be the final input item.');
      }
    }
  }

  return Object.freeze({
    provider: 'codex',
    stream: true,
    validateInput(body, chatCompletions = false) {
      if (validated || ![model, `codex/${model}`].includes(body?.model)) throw unavailable();
      let input = ingress === '/v1/messages' ? messagesInput(model, body) : chatCompletions ? chatInput(model, body) : body;
      if (compact) {
        input = { ...input, stream: true };
        validate(input, true);
        const history = normalizeResponsesInput(input.input);
        if (history.some(item => item.type === 'compaction_trigger')) {
          throw localFeatureError('compaction_trigger', 'The Codex compact endpoint adds the compaction trigger.');
        }
        input = { ...input, input: [...history, { type: 'compaction_trigger' }] };
      }
      validate(input, true);
      validated = true;
      return input;
    },
    prepareInput: inlineRemoteImages,
    async prepare({ url, options, proxyOptions, provider, model: selectedModel, stream }) {
      if (prepared || !validated || provider !== 'codex' || selectedModel !== model || url !== endpoint || stream !== true) throw unavailable();
      prepared = true;
      const body = JSON.parse(options.body);
      validate(body);
      const headers = new Headers(options.headers);
      if (body.model !== model || body.service_tier !== expectedWireTier || body.store !== false || headers.get('authorization') !== `Bearer ${accessToken}` ||
          headers.get('chatgpt-account-id') !== accountId || headers.get('content-type') !== 'application/json' ||
          headers.get(liteHeader) !== (responsesLite ? 'true' : null) ||
          (responsesLite && (body.tools !== null || !Array.isArray(body.input) ||
            !body.input.some(item => item.type === 'additional_tools')))) throw unavailable();

      const { proof, price } = await identity.bindCodexAccount(routeProof, connectionId, accessToken, accountId, priceBasis, selectedProxy);
      const initiate = await prepareAccountedDirectPost(url, options, proxyOptions, selectedProxy);
      const attempt = identity.prepare({ attemptId: randomUUID(), provider, model, startedAt: budgetInstant(clock), price }, routeProof, proof);
      return Object.freeze({
        dispatch: () => identity.dispatch(attempt.ack, budgetInstant(clock), initiate),
        priceCacheWrites: 'included-in-input',
        inputEstimate: estimateCodexInput(body),
        settleResponses: attempt.settle,
        overloadSuccessor(evidence, receipt) {
          if (!receipt?.recorded || receipt.replay || !evidence) return null;
          const categories = price.usageSemantics?.requiredCategories ?? Object.keys(price.rates);
          return categories.every(category => evidence.components.some(item => item.category === category))
            ? attempt.successorRoute() : null;
        },
        successorRoute: attempt.successorRoute,
        settleAuthError: usage => settleOAuthErrorUsage(attempt, price, responsesTokenUsage(usage, 'included-in-input')),
      });
    },
  });
}

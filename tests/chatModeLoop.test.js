/** chat_mode (Builder button) resolution inside runOrchestratorLoop (prototype). */
jest.mock('../services/logger', () => ({ createLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));
jest.mock('../services/database', () => ({ connectToDatabase: jest.fn().mockResolvedValue({}) }));
jest.mock('../services/workflowMonitorService', () => ({ registerWorkflowWatch: jest.fn() }));
jest.mock('../services/memory/conversationContextService', () => ({ buildConversationContext: jest.fn() }));
jest.mock('../services/sseUtils', () => ({ emitSSE: jest.fn(), writeSseEvent: jest.fn() }));
const mockGetChatSession = jest.fn();
const mockAddMessages = jest.fn().mockResolvedValue(true);
jest.mock('../services/dbUtils', () => {
    const actual = jest.requireActual('../services/dbUtils');
    return { ...actual, getChatSession: mockGetChatSession, createChatSession: jest.fn(), addMessagesToSession: mockAddMessages, addWorkflowIdToSession: jest.fn(), getModelData: jest.fn().mockRejectedValue(new Error('no model')) };
});

// Capture the orchestrator request by intercepting axios (non-streaming path).
let lastRequest = null;
jest.mock('axios', () => ({
    post: jest.fn(async (url, body) => { lastRequest = body; throw new Error('stub upstream'); }),
    get: jest.fn(),
}));

const { executeOrchestratorLoop } = require('../services/orchestratorClient');

async function run(opts) {
    lastRequest = null;
    try { await executeOrchestratorLoop({ query: 'q', session_id: 's1', user_id: 'u', model: 'm', ...opts }); } catch (e) { /* stub upstream */ }
    return lastRequest;
}

beforeEach(() => { jest.clearAllMocks(); mockAddMessages.mockResolvedValue(true); });

describe('runOrchestratorLoop chat_mode resolution', () => {
    test('a builder-mode session pins the pipeline builder', async () => {
        mockGetChatSession.mockResolvedValue({ session_id: 's1', chat_mode: 'builder', messages: [] });
        expect((await run({ chat_mode: 'normal' })).target_agent).toBe('service_builder');
    });
    test('a normal or legacy session leaves routing to the router', async () => {
        mockGetChatSession.mockResolvedValue({ session_id: 's1', messages: [] });
        expect((await run({ chat_mode: 'builder' })).target_agent).toBeNull();
    });
    test('a target named by the request wins over builder mode', async () => {
        mockGetChatSession.mockResolvedValue({ session_id: 's1', chat_mode: 'builder', messages: [] });
        const actions = [{ tool: 'submit_gowe_job', arguments: { workflow_id: 'wf', inputs: {} }, summary: 'wf' }];
        expect((await run({ execute_once: true, target_agent: 'service', replay_actions: actions })).target_agent).toBe('service');
    });
    test('an ephemeral turn uses the request mode', async () => {
        mockGetChatSession.mockResolvedValue({ session_id: 's1', messages: [] });
        expect((await run({ save_chat: false, chat_mode: 'builder' })).target_agent).toBe('service_builder');
    });
});

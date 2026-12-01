/**
 * Tests for the Builder button (chat_mode) plumbing in the gateway (prototype,
 * service-builder branch). Same shape as executionMode.test.js, whose mocks
 * this file copies.
 *
 * Original header of executionMode.test.js follows.
 *
 *  - POST /update-session-execution-mode
 *  - POST /copilot-agent write-through of execution_mode
 *  - plan steps run in Plan mode (the 409 PLAN_MODE guard was removed, D4 Phase 3)
 *  - mapOrchestratorEvent('execution_blocked') -> SSE + persisted card
 *  - normalizeExecutionMode / isValidExecutionMode helpers
 *  - POST /copilot-agent replay_actions (checked against the stored card)
 *
 * Mocks MongoDB access (dbUtils) so no database is needed.
 */

const express = require('express');
const http = require('http');

const mockGetChatSession = jest.fn();
const mockSetSessionExecutionMode = jest.fn();
const mockSetSessionChatMode = jest.fn();
const mockRegisterChatSession = jest.fn();
const mockMarkExecutionCardAnswered = jest.fn();

jest.mock('../services/dbUtils', () => {
    const actual = jest.requireActual('../services/dbUtils');
    return {
        ...actual,
    isSessionArchived: jest.fn().mockResolvedValue(false),
        getChatSession: mockGetChatSession,
        getSessionOwnerIds: jest.fn().mockResolvedValue([]),
        getSessionIdForActiveJob: jest.fn().mockResolvedValue(null),
        setSessionExecutionMode: mockSetSessionExecutionMode,
        setSessionChatMode: mockSetSessionChatMode,
        registerChatSession: mockRegisterChatSession,
        markExecutionCardAnswered: mockMarkExecutionCardAnswered,
        getModelData: jest.fn(),
        getSessionMessages: jest.fn(),
        getSessionTitle: jest.fn(),
        getUserSessions: jest.fn(),
        updateSessionTitle: jest.fn(),
        deleteSession: jest.fn(),
        addMessagesToSession: jest.fn(),
        addWorkflowIdToSession: jest.fn(),
        rateConversation: jest.fn(),
        rateMessage: jest.fn(),
        getSessionFilesPaginated: jest.fn(),
        getSessionStorageSize: jest.fn(),
        getUserWorkflowIds: jest.fn(),
    };
});

jest.mock('../services/logger', () => ({
    createLogger: () => ({
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

jest.mock('../services/database', () => ({
    connectToDatabase: jest.fn().mockResolvedValue({}),
}));

jest.mock('../services/chatService', () => ({}));

jest.mock('../middleware/auth', () => ({
    requireAuth: (req, res, next) => { req.user = 'alice@patricbrc.org'; next(); },
    resolveUserId: (req, userId) => ({ userId: userId || 'alice@patricbrc.org' }),
}));

jest.mock('../prompts', () => ({}));

const mockEmitSSE = jest.fn();
jest.mock('../services/sseUtils', () => ({
    writeSseEvent: jest.fn(),
    emitSSE: mockEmitSSE,
}));

jest.mock('../config.json', () => ({}), { virtual: true });

const mockRunChatTurn = jest.fn(async (req, res) => {
    res.status(200).json({ ran: true });
});
jest.mock('../services/chatRunner', () => ({
    runChatTurn: mockRunChatTurn,
    setCancelFlag: jest.fn(),
    releaseSessionTurnForJob: jest.fn(),
}));

jest.mock('../services/sessionStreamRegistry', () => ({
    register: jest.fn(),
    unregister: jest.fn(),
    pushToSession: jest.fn(),
}));

jest.mock('../services/workflowMonitorService', () => ({
    registerWorkflowWatch: jest.fn(),
}));

jest.mock('../services/memory/conversationContextService', () => ({
    buildConversationContext: jest.fn(),
}));

let request;
let server;

beforeAll(() => {
    const chatRoutes = require('../routes/chatRoutes');
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use('/copilot-api/chatbrc', chatRoutes);
    server = http.createServer(app);

    request = (method, path, body) => new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : '';
        const req = http.request({
            method,
            path,
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
            port: server.address().port,
        }, (res) => {
            let raw = '';
            res.on('data', (c) => { raw += c; });
            res.on('end', () => {
                let parsed = null;
                try { parsed = raw ? JSON.parse(raw) : null; } catch (e) { parsed = raw; }
                resolve({ status: res.statusCode, body: parsed });
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });

    return new Promise((resolve) => server.listen(0, resolve));
});

afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
    jest.clearAllMocks();
    mockRegisterChatSession.mockResolvedValue({ created: false });
    mockSetSessionExecutionMode.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    mockSetSessionChatMode.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    mockMarkExecutionCardAnswered.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
});

const BASE = '/copilot-api/chatbrc';

const { normalizeChatMode, isValidChatMode, targetAgentForTurn } = jest.requireActual('../services/dbUtils');

describe('chat mode helpers', () => {
    test('normal unless builder', () => {
        expect(normalizeChatMode('builder')).toBe('builder');
        for (const v of [undefined, null, '', 'normal', 'BUILDER', 'plan']) {
            expect(normalizeChatMode(v)).toBe('normal');
        }
        expect(isValidChatMode('normal') && isValidChatMode('builder')).toBe(true);
        expect(isValidChatMode('service_builder')).toBe(false);
    });
    test('a named target wins; builder mode pins the builder; normal leaves it to the router', () => {
        expect(targetAgentForTurn('service', 'builder')).toBe('service');
        expect(targetAgentForTurn(null, 'builder')).toBe('service_builder');
        expect(targetAgentForTurn(null, 'normal')).toBeNull();
        expect(targetAgentForTurn(null, undefined)).toBeNull();
    });
});

describe('POST /update-session-chat-mode', () => {
    test('persists a valid mode', async () => {
        const res = await request('POST', `${BASE}/update-session-chat-mode`, { session_id: 's1', chat_mode: 'builder' });
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ session_id: 's1', chat_mode: 'builder' });
        expect(mockRegisterChatSession).toHaveBeenCalledWith('s1', 'alice@patricbrc.org');
        expect(mockSetSessionChatMode).toHaveBeenCalledWith('s1', 'alice@patricbrc.org', 'builder');
    });
    test('rejects an invalid mode and a missing session', async () => {
        expect((await request('POST', `${BASE}/update-session-chat-mode`, { session_id: 's1', chat_mode: 'service_builder' })).status).toBe(400);
        expect((await request('POST', `${BASE}/update-session-chat-mode`, { chat_mode: 'builder' })).status).toBe(400);
        expect(mockSetSessionChatMode).not.toHaveBeenCalled();
    });
    test('404 when the session is not owned', async () => {
        mockSetSessionChatMode.mockResolvedValueOnce({ matchedCount: 0 });
        expect((await request('POST', `${BASE}/update-session-chat-mode`, { session_id: 'o', chat_mode: 'normal' })).status).toBe(404);
    });
});

describe('POST /copilot-agent chat_mode write-through', () => {
    test('persists chat_mode before the turn and forwards it', async () => {
        const order = [];
        mockSetSessionChatMode.mockImplementation(async () => { order.push('persist'); return { matchedCount: 1 }; });
        mockRunChatTurn.mockImplementation(async (req, res) => { order.push('turn'); res.status(200).json({}); });
        const res = await request('POST', `${BASE}/copilot-agent`, {
            query: 'build a tool chain', model: 'm', session_id: 's1', chat_mode: 'builder', stream: true,
        });
        expect(res.status).toBe(200);
        expect(order).toEqual(['persist', 'turn']);
        expect(mockRunChatTurn.mock.calls[0][2].chat_mode).toBe('builder');
        // The route does not pin the agent itself; the loop reads the stored mode.
        expect(mockRunChatTurn.mock.calls[0][2].target_agent).toBeNull();
    });
    test('absent chat_mode is not persisted; an invalid one is refused', async () => {
        await request('POST', `${BASE}/copilot-agent`, { query: 'hi', model: 'm', session_id: 's1', stream: true });
        expect(mockSetSessionChatMode).not.toHaveBeenCalled();
        const res = await request('POST', `${BASE}/copilot-agent`, { query: 'hi', model: 'm', session_id: 's1', chat_mode: 'x', stream: true });
        expect(res.status).toBe(400);
    });
});

describe("mapOrchestratorEvent('pipeline_ready')", () => {
    test('emits the SSE event and persists a pipeline card on state', () => {
        const { mapOrchestratorEvent } = require('../services/orchestratorClient');
        const state = {};
        const stream = {};
        const card = { name: 'p', chain: 'trim:fastp -> asm:spades', check: { ok: true, errors: [], warnings: [] },
                       pipeline: { schema: 'modpipe/pipeline/v1', steps: {} } };
        mapOrchestratorEvent('pipeline_ready', { agent: 'service_builder', pipeline_card: card }, stream, state);
        const sse = mockEmitSSE.mock.calls.find(c => c[1] === 'pipeline_ready');
        expect(sse[0]).toBe(stream);
        expect(sse[2].card).toEqual({ card_type: 'pipeline', card_payload: card });
        expect(sse[2].agent).toBe('service_builder');
        expect(state.card).toBe(sse[2].card);
    });
});

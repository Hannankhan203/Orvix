import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import firebase from 'firebase/compat/app';
import 'firebase/compat/firestore';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment
} from '@firebase/rules-unit-testing';

const REPO_ROOT = process.cwd();
const RULES_PATH = path.join(REPO_ROOT, 'firestore.rules');
const FIREBASE_JSON_PATH = path.join(REPO_ROOT, 'firebase.json');

const REQUIRE_EMULATOR = process.env.REQUIRE_FIRESTORE_EMULATOR === '1';

function resolveEmulatorHostPort(): { host: string; port: number } {
  const envHost = process.env.FIRESTORE_EMULATOR_HOST;
  if (envHost && envHost.includes(':')) {
    const [host, rawPort] = envHost.split(':');
    const port = Number(rawPort);
    if (host && Number.isInteger(port) && port > 0) {
      return { host, port };
    }
  }
  if (fs.existsSync(FIREBASE_JSON_PATH)) {
    const cfg = JSON.parse(fs.readFileSync(FIREBASE_JSON_PATH, 'utf8'));
    const host = cfg?.emulators?.firestore?.host;
    const port = Number(cfg?.emulators?.firestore?.port);
    if (host && Number.isInteger(port) && port > 0) {
      return { host, port };
    }
  }
  return { host: '127.0.0.1', port: 8085 };
}

async function isFirestoreEmulatorReachable(host: string, port: number, timeoutMs = 800): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://${host}:${port}/`, { signal: controller.signal });
    const body = (await res.text()).trim();
    return res.ok && body === 'Ok';
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function makeChatDoc(userId: string, chatId: string, overrides: Record<string, unknown> = {}) {
  return {
    id: chatId,
    title: 'Test Conversation',
    userId,
    mode: 'general',
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
    isPinned: false,
    pinnedAt: null,
    hasCustomTitle: false,
    isImported: false,
    importedFromShareId: null,
    ...overrides
  };
}

function makeMessageDoc(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    sender: 'user',
    content: 'Hello from Orvix',
    modelUsed: null,
    provider: null,
    responseTimeMs: null,
    parentMessageId: null,
    interactionId: null,
    createdAtMs: 1733356800000,
    activeAlternativeId: null,
    alternatives: [],
    attachments: [],
    referencedAttachments: [],
    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
    clientTimestamp: '10:30 AM',
    ...overrides
  };
}

function makeAttachment(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `${id}.pdf`,
    originalName: `${id}.pdf`,
    size: 1024,
    formattedSize: '1.0 KB',
    type: 'application/pdf',
    mimeType: 'application/pdf',
    extension: 'PDF',
    isImage: false,
    status: 'ready',
    extraction: {
      text: 'Extracted document body text',
      fileType: 'pdf',
      wasTruncated: false,
      pages: [{ pageNumber: 1, text: 'Page 1' }]
    },
    storageProvider: 'supabase',
    storagePath: `user-alice/${id}.pdf`,
    bucket: 'orvix-attachments',
    storageBucket: 'orvix-attachments',
    chatId: 'chat-1',
    conversationId: 'chat-1',
    userId: 'alice',
    uploadedAt: '2026-12-04T10:30:00.000Z',
    expiresAt: 1733443200000,
    isCloud: true,
    ...overrides
  };
}

function makeAlternative(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    parentMessageId: 'msg-user-1',
    interactionId: 'ix-1',
    sender: 'assistant',
    content: 'Alternative response content',
    provider: 'gemini',
    modelUsed: 'gemini-2.5-flash',
    responseTimeMs: 420,
    timestamp: '10:30 AM',
    createdAt: 1733356800500,
    createdAtMs: 1733356800500,
    attachments: [],
    referencedAttachments: [],
    isError: false,
    isStopped: false,
    isInterrupted: false,
    ...overrides
  };
}

let testEnv: RulesTestEnvironment | null = null;
let emulatorAvailable = false;
let emulatorSkipReason = '';

before(async () => {
  const { host, port } = resolveEmulatorHostPort();
  const reachable = await isFirestoreEmulatorReachable(host, port);

  if (!reachable) {
    const msg = `Firestore Emulator not reachable at ${host}:${port} (requires Java 11+ and firebase emulators:exec --only firestore)`;
    if (REQUIRE_EMULATOR) {
      throw new Error(`${msg} and REQUIRE_FIRESTORE_EMULATOR=1 was set.`);
    }
    emulatorSkipReason = msg;
    emulatorAvailable = false;
    return;
  }

  try {
    testEnv = await initializeTestEnvironment({
      projectId: 'demo-orvix-rm102',
      firestore: {
        host,
        port,
        rules: fs.readFileSync(RULES_PATH, 'utf8')
      }
    });
    emulatorAvailable = true;
  } catch (err: any) {
    if (REQUIRE_EMULATOR) {
      throw err;
    }
    emulatorSkipReason = `Failed to initialize Firestore Emulator test environment: ${err?.message || err}`;
    emulatorAvailable = false;
  }
});

beforeEach(async () => {
  if (testEnv) {
    await testEnv.clearFirestore();
  }
});

after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

function requireLiveEmulatorOrSkip(t: test.TestContext): RulesTestEnvironment | null {
  if (!emulatorAvailable || !testEnv) {
    t.skip(emulatorSkipReason || 'Firestore Emulator unavailable');
    return null;
  }
  return testEnv;
}

test('RM-102 Emulator 1: Valid user and assistant message writes succeed for conversation owner', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  await assertSucceeds(aliceDb.doc('users/alice/chats/chat-1').set(makeChatDoc('alice', 'chat-1')));
  await assertSucceeds(
    aliceDb.doc('users/alice/chats/chat-1/messages/msg-1').set(makeMessageDoc('msg-1', { sender: 'user' }))
  );
  await assertSucceeds(
    aliceDb.doc('users/alice/chats/chat-1/messages/msg-2').set(
      makeMessageDoc('msg-2', {
        sender: 'assistant',
        content: 'Here is a verified response.',
        provider: 'gemini',
        modelUsed: 'gemini-2.5-flash',
        responseTimeMs: 315,
        parentMessageId: 'msg-1',
        interactionId: 'ix-1'
      })
    )
  );
});

test('RM-102 Emulator 2: Valid truncated message (wasTruncated=true, non-negative originalByteLength) succeeds on create and update', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  const msgRef = aliceDb.doc('users/alice/chats/chat-1/messages/msg-trunc');
  await assertSucceeds(
    msgRef.set(
      makeMessageDoc('msg-trunc', {
        sender: 'assistant',
        content: 'Truncated body [Notice: Message exceeded 100 KB Firestore storage limit and was truncated.]',
        wasTruncated: true,
        originalByteLength: 145_320
      })
    )
  );

  await assertSucceeds(
    msgRef.set(
      makeMessageDoc('msg-trunc', {
        sender: 'assistant',
        content: 'Truncated body updated',
        wasTruncated: true,
        originalByteLength: 0
      }),
      { merge: true }
    )
  );
});

test('RM-102 Emulator 3: Invalid wasTruncated (non-boolean types) fails', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/bad-trunc-str').set(
      makeMessageDoc('bad-trunc-str', { wasTruncated: 'true' })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/bad-trunc-num').set(
      makeMessageDoc('bad-trunc-num', { wasTruncated: 1 })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/bad-trunc-null').set(
      makeMessageDoc('bad-trunc-null', { wasTruncated: null })
    )
  );
});

test('RM-102 Emulator 4: Negative or non-numeric originalByteLength fails', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/bad-len-neg').set(
      makeMessageDoc('bad-len-neg', { wasTruncated: true, originalByteLength: -1 })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/bad-len-str').set(
      makeMessageDoc('bad-len-str', { wasTruncated: true, originalByteLength: '120000' })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/bad-len-null').set(
      makeMessageDoc('bad-len-null', { wasTruncated: true, originalByteLength: null })
    )
  );
});

test('RM-102 Emulator 5: Valid alternatives, attachments, and referencedAttachments (including recovery/truncation fields & max-bound 20) succeed', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  const validAttachments = Array.from({ length: 20 }, (_, i) => makeAttachment(`att-${i}`));
  await assertSucceeds(
    aliceDb.doc('users/alice/chats/chat-1/messages/msg-user-atts').set(
      makeMessageDoc('msg-user-atts', {
        sender: 'user',
        attachments: validAttachments
      })
    )
  );

  const validAlternatives = Array.from({ length: 20 }, (_, i) =>
    makeAlternative(`alt-${i}`, {
      wasTruncated: i === 0,
      originalByteLength: i === 0 ? 115000 : 512,
      failedPrompt: i === 1 ? 'Retry me' : '',
      failedProvider: i === 1 ? 'groq' : '',
      canSwitchProvider: i === 1,
      errorCode: i === 1 ? 'RATE_LIMIT' : '',
      status: i === 1 ? 429 : null,
      httpStatus: i === 1 ? 429 : null,
      suggestedProviders: i === 1 ? ['gemini', 'openrouter'] : [],
      referencedAttachments: i === 0 ? [makeAttachment('ref-0')] : []
    })
  );

  await assertSucceeds(
    aliceDb.doc('users/alice/chats/chat-1/messages/msg-asst-alts').set(
      makeMessageDoc('msg-asst-alts', {
        sender: 'assistant',
        activeAlternativeId: 'alt-0',
        alternatives: validAlternatives,
        referencedAttachments: [makeAttachment('ref-top')]
      })
    )
  );
});

test('RM-102 Emulator 6: Malformed alternatives fail (wrong type, malformed item, wrong sender, unexpected field, invalid nested truncation)', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/alt-not-list').set(
      makeMessageDoc('alt-not-list', { sender: 'assistant', alternatives: { id: 'alt-1', content: 'x' } })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/alt-item-str').set(
      makeMessageDoc('alt-item-str', { sender: 'assistant', alternatives: ['not-a-map'] })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/alt-bad-sender').set(
      makeMessageDoc('alt-bad-sender', {
        sender: 'assistant',
        alternatives: [makeAlternative('alt-1', { sender: 'user' })]
      })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/alt-extra-key').set(
      makeMessageDoc('alt-extra-key', {
        sender: 'assistant',
        alternatives: [makeAlternative('alt-1', { isAdmin: true })]
      })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/alt-neg-bytes').set(
      makeMessageDoc('alt-neg-bytes', {
        sender: 'assistant',
        alternatives: [makeAlternative('alt-1', { wasTruncated: true, originalByteLength: -10 })]
      })
    )
  );
});

test('RM-102 Emulator 7: Malformed attachments & referencedAttachments fail (wrong type, missing required fields, raw blobs/base64, negative size)', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/att-not-list').set(
      makeMessageDoc('att-not-list', { attachments: 'bad' })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/att-missing-name').set(
      makeMessageDoc('att-missing-name', { attachments: [{ id: 'att-1' }] })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/att-neg-size').set(
      makeMessageDoc('att-neg-size', { attachments: [makeAttachment('att-1', { size: -5 })] })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/att-raw-base64').set(
      makeMessageDoc('att-raw-base64', {
        attachments: [makeAttachment('att-1', { extraction: { text: 'ok', base64: 'YWJj' } })]
      })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/refatt-bad-dataurl').set(
      makeMessageDoc('refatt-bad-dataurl', {
        sender: 'assistant',
        referencedAttachments: [makeAttachment('ref-1', { extraction: { text: 'ok', dataUrl: 'data:text/plain;base64,YQ==' } })]
      })
    )
  );
});

test('RM-102 Emulator 8: Over-limit arrays (>20 top-level, >15 nested inside alternatives) fail', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/over-alts').set(
      makeMessageDoc('over-alts', {
        sender: 'assistant',
        alternatives: Array.from({ length: 21 }, (_, i) => makeAlternative(`alt-${i}`))
      })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/over-atts').set(
      makeMessageDoc('over-atts', {
        attachments: Array.from({ length: 21 }, (_, i) => makeAttachment(`att-${i}`))
      })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/over-ref-atts').set(
      makeMessageDoc('over-ref-atts', {
        sender: 'assistant',
        referencedAttachments: Array.from({ length: 21 }, (_, i) => makeAttachment(`ref-${i}`))
      })
    )
  );
  await assertFails(
    aliceDb.doc('users/alice/chats/chat-1/messages/over-nested-atts').set(
      makeMessageDoc('over-nested-atts', {
        sender: 'assistant',
        alternatives: [
          makeAlternative('alt-0', {
            referencedAttachments: Array.from({ length: 16 }, (_, i) => makeAttachment(`nested-${i}`))
          })
        ]
      })
    )
  );
});

test('RM-102 Emulator 9: Unauthenticated and cross-user access to chats and messages is strictly denied', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const unauthedDb = env.unauthenticatedContext().firestore();
  const aliceDb = env.authenticatedContext('alice').firestore();
  const bobDb = env.authenticatedContext('bob').firestore();

  await assertSucceeds(aliceDb.doc('users/alice/chats/chat-1').set(makeChatDoc('alice', 'chat-1')));
  await assertSucceeds(aliceDb.doc('users/alice/chats/chat-1/messages/msg-1').set(makeMessageDoc('msg-1')));

  // Unauthenticated denied
  await assertFails(unauthedDb.doc('users/alice/chats/chat-1').get());
  await assertFails(unauthedDb.doc('users/alice/chats/chat-1').set(makeChatDoc('alice', 'chat-1')));
  await assertFails(unauthedDb.doc('users/alice/chats/chat-1/messages/msg-1').get());
  await assertFails(unauthedDb.doc('users/alice/chats/chat-1/messages/msg-2').set(makeMessageDoc('msg-2')));

  // Cross-user denied
  await assertFails(bobDb.doc('users/alice/chats/chat-1').get());
  await assertFails(bobDb.doc('users/alice/chats/chat-1').update({ title: 'Hijacked' }));
  await assertFails(bobDb.doc('users/alice/chats/chat-1/messages/msg-1').get());
  await assertFails(bobDb.doc('users/alice/chats/chat-1/messages/msg-2').set(makeMessageDoc('msg-2')));
  await assertFails(bobDb.doc('users/alice/chats/chat-1/messages/msg-1').delete());
});

test('RM-102 Emulator 10: Immutable fields on messages (id, sender) and chats (id, userId) are enforced and hasCustomTitle validated', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  const chatRef = aliceDb.doc('users/alice/chats/chat-1');
  const msgRef = aliceDb.doc('users/alice/chats/chat-1/messages/msg-1');

  await assertSucceeds(chatRef.set(makeChatDoc('alice', 'chat-1')));
  await assertSucceeds(chatRef.update({ title: 'Renamed Thread', hasCustomTitle: true }));
  await assertFails(chatRef.update({ hasCustomTitle: 'true' }));
  await assertFails(chatRef.update({ id: 'different-chat-id' }));
  await assertFails(chatRef.update({ userId: 'bob' }));

  await assertSucceeds(msgRef.set(makeMessageDoc('msg-1', { sender: 'user' })));
  await assertFails(msgRef.set(makeMessageDoc('msg-1', { id: 'msg-other', sender: 'user' })));
  await assertFails(msgRef.set(makeMessageDoc('msg-1', { sender: 'assistant' })));
});

test('RM-102 Emulator 11: uploadedFiles collection denies all direct client reads and writes while Admin writes succeed', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  await env.withSecurityRulesDisabled(async (adminCtx) => {
    await adminCtx.firestore().doc('uploadedFiles/file-1').set({
      id: 'file-1',
      originalName: 'secret.pdf',
      diskFilename: 'file-1.pdf',
      mimeType: 'application/pdf',
      extension: 'pdf',
      size: 2048,
      formattedSize: '2.0 KB',
      status: 'ready',
      uploadedAt: '2026-12-04T10:30:00.000Z',
      expiresAt: 1733443200000,
      userId: 'alice',
      isPermanent: true
    });
  });

  const unauthedDb = env.unauthenticatedContext().firestore();
  const aliceDb = env.authenticatedContext('alice').firestore();

  await assertFails(unauthedDb.doc('uploadedFiles/file-1').get());
  await assertFails(unauthedDb.doc('uploadedFiles/file-2').set({ id: 'file-2' }));
  await assertFails(aliceDb.doc('uploadedFiles/file-1').get());
  await assertFails(aliceDb.collection('uploadedFiles').get());
  await assertFails(aliceDb.doc('uploadedFiles/file-2').set({ id: 'file-2', userId: 'alice' }));
  await assertFails(aliceDb.doc('uploadedFiles/file-1').update({ status: 'hacked' }));
  await assertFails(aliceDb.doc('uploadedFiles/file-1').delete());
});

test('RM-102 Emulator 12: Internal server collections (sharedChats, uploadQuotas, uploadTickets) remain strictly client-denied', async (t) => {
  const env = requireLiveEmulatorOrSkip(t);
  if (!env) return;

  const aliceDb = env.authenticatedContext('alice').firestore();
  const unauthedDb = env.unauthenticatedContext().firestore();

  await assertFails(unauthedDb.doc('sharedChats/share1234567890').get());
  await assertFails(aliceDb.doc('sharedChats/share1234567890').set({ id: 'share1234567890' }));
  await assertFails(aliceDb.doc('uploadQuotas/q-alice').get());
  await assertFails(aliceDb.doc('uploadQuotas/q-alice').set({ committed: 0 }));
  await assertFails(aliceDb.doc('uploadTickets/t-alice').get());
  await assertFails(aliceDb.doc('uploadTickets/t-alice').set({ ticketId: 't-alice' }));
  await assertFails(aliceDb.doc('arbitraryCollection/doc-1').set({ foo: 'bar' }));
});

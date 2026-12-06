import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  MAX_ATTACHMENT_EXTRACTION_BYTES,
  MAX_FIRESTORE_MESSAGE_BYTES,
  buildFirestoreMessagePayload,
  sanitizeExtractionForStorage,
  sanitizeMessageForStorage,
  serializeAttachmentForStorage
} from '../src/services/chatStorageService.js';

const REPO_ROOT = process.cwd();
const RULES_PATH = path.join(REPO_ROOT, 'firestore.rules');
const BLUEPRINT_PATH = path.join(REPO_ROOT, 'firebase-blueprint.json');
const FIREBASE_JSON_PATH = path.join(REPO_ROOT, 'firebase.json');

function extractHasOnlyList(source: string, anchorRegex: RegExp): string[] {
  const match = source.match(anchorRegex);
  assert.ok(match, `Expected pattern ${anchorRegex} in firestore.rules`);
  const listRaw = match[1];
  return Array.from(listRaw.matchAll(/'([^']+)'/g)).map((m) => m[1]);
}

test('RM-102: firestore.rules enforces truncation metadata, array validation, uploadedFiles deny-all, and removes unused isNonAnonymousUser()', () => {
  const rules = fs.readFileSync(RULES_PATH, 'utf8');

  // Unused helper must be removed
  assert.equal(/\bisNonAnonymousUser\b/.test(rules), false, 'Unused isNonAnonymousUser() helper should be removed');

  // Truncation metadata rules on messages & alternatives
  assert.match(rules, /function\s+isValidMessagePayload\s*\(/);
  assert.match(rules, /'wasTruncated'/);
  assert.match(rules, /'originalByteLength'/);
  assert.match(rules, /data\.wasTruncated\s+is\s+bool/);
  assert.match(rules, /data\.originalByteLength\s+is\s+number\s*&&\s*data\.originalByteLength\s*>=\s*0/);

  // Array & element validation helpers
  assert.match(rules, /function\s+isValidAttachmentExtraction\s*\(/);
  assert.match(rules, /function\s+isValidAttachmentItem\s*\(/);
  assert.match(rules, /function\s+isValidAttachmentList\s*\(/);
  assert.match(rules, /function\s+isValidNestedAttachmentList\s*\(/);
  assert.match(rules, /function\s+isValidAlternativeItem\s*\(/);
  assert.match(rules, /function\s+isValidAlternativesList\s*\(/);
  assert.match(rules, /isValidAlternativesList\(data\.alternatives\)/);
  assert.match(rules, /isValidAttachmentList\(data\.attachments\)/);
  assert.match(rules, /isValidAttachmentList\(data\.referencedAttachments\)/);

  // Preserve chat hasCustomTitle & uploadedFiles deny-all
  assert.match(rules, /'hasCustomTitle'/);
  assert.match(rules, /match\s+\/uploadedFiles\/\{fileId\}\s*\{[\s\S]*?allow\s+read,\s*write:\s*if\s+false;/);
  assert.match(rules, /match\s+\/sharedChats\/\{shareId\}\s*\{[\s\S]*?allow\s+get:\s*if\s+false;[\s\S]*?allow\s+list:\s*if\s+false;[\s\S]*?allow\s+create,\s*update,\s*delete:\s*if\s+false;/);
  assert.match(rules, /match\s+\/uploadQuotas\/\{quotaDocId\}\s*\{[\s\S]*?allow\s+read,\s*write:\s*if\s+false;/);
  assert.match(rules, /match\s+\/uploadTickets\/\{ticketId\}\s*\{[\s\S]*?allow\s+read,\s*write:\s*if\s+false;/);

  // Balanced braces check
  let depth = 0;
  for (const ch of rules) {
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    assert.ok(depth >= 0, 'firestore.rules has unexpected closing brace');
  }
  assert.equal(depth, 0, 'firestore.rules must have balanced braces');

  // Preserve firebase.json emulator rules config
  assert.equal(fs.existsSync(FIREBASE_JSON_PATH), true, 'firebase.json must exist');
  const firebaseCfg = JSON.parse(fs.readFileSync(FIREBASE_JSON_PATH, 'utf8'));
  assert.equal(firebaseCfg?.firestore?.rules, 'firestore.rules');
});

test('RM-102: firebase-blueprint.json is synchronized with firestore.rules collections and runtime entity schemas', () => {
  const rules = fs.readFileSync(RULES_PATH, 'utf8');
  const blueprint = JSON.parse(fs.readFileSync(BLUEPRINT_PATH, 'utf8'));

  assert.ok(blueprint.entities, 'Blueprint must define entities');
  assert.ok(blueprint.firestore, 'Blueprint must define firestore paths');

  // 1-to-1 collection path parity
  const expectedPaths = [
    '/users/{userId}',
    '/users/{userId}/settings/{settingId}',
    '/users/{userId}/chats/{chatId}',
    '/users/{userId}/chats/{chatId}/messages/{messageId}',
    '/sharedChats/{shareId}',
    '/uploadQuotas/{quotaDocId}',
    '/uploadTickets/{ticketId}',
    '/uploadedFiles/{fileId}'
  ];
  assert.deepEqual(
    Object.keys(blueprint.firestore).sort(),
    [...expectedPaths].sort(),
    'Blueprint firestore paths must match all Firestore collections in firestore.rules'
  );

  for (const colPath of expectedPaths) {
    const refName = blueprint.firestore[colPath]?.schema?.$ref;
    assert.ok(refName && blueprint.entities[refName], `Path ${colPath} must reference valid entity ${refName}`);
  }

  // Chat entity parity (including hasCustomTitle)
  const chatRuleKeys = extractHasOnlyList(
    rules,
    /match\s+\/chats\/\{chatId\}[\s\S]*?allow\s+create:[\s\S]*?keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
  );
  const chatBlueprintProps = Object.keys(blueprint.entities.Chat.properties);
  assert.deepEqual(
    [...chatBlueprintProps].sort(),
    [...chatRuleKeys].sort(),
    'Chat blueprint properties must match firestore.rules allowed keys'
  );
  assert.equal(blueprint.entities.Chat.properties.hasCustomTitle?.type, 'boolean');

  // ChatMessage entity parity (including wasTruncated, originalByteLength, array item schemas)
  const msgRuleKeys = extractHasOnlyList(
    rules,
    /function\s+isValidMessagePayload\(data\)\s*\{\s*return\s+data\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
  );
  const msgProps = blueprint.entities.ChatMessage.properties;
  assert.deepEqual(
    Object.keys(msgProps).sort(),
    [...msgRuleKeys].sort(),
    'ChatMessage blueprint properties must match isValidMessagePayload allowed keys'
  );
  assert.equal(msgProps.wasTruncated?.type, 'boolean');
  assert.equal(msgProps.originalByteLength?.type, 'number');
  assert.equal(msgProps.originalByteLength?.minimum, 0);

  // Alternatives array parity
  const altRuleKeys = extractHasOnlyList(
    rules,
    /function\s+isValidAlternativeItem\(alt\)\s*\{[\s\S]*?alt\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
  );
  assert.equal(msgProps.alternatives?.maxItems, 20);
  assert.deepEqual(
    Object.keys(msgProps.alternatives?.items?.properties || {}).sort(),
    [...altRuleKeys].sort(),
    'ChatMessage.alternatives.items properties must match isValidAlternativeItem allowed keys'
  );

  // Attachments & referencedAttachments array parity
  const attRuleKeys = extractHasOnlyList(
    rules,
    /function\s+isValidAttachmentItem\(att\)\s*\{[\s\S]*?att\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
  );
  assert.equal(msgProps.attachments?.maxItems, 20);
  assert.equal(msgProps.referencedAttachments?.maxItems, 20);
  assert.deepEqual(
    Object.keys(msgProps.attachments?.items?.properties || {}).sort(),
    [...attRuleKeys].sort(),
    'ChatMessage.attachments.items properties must match isValidAttachmentItem allowed keys'
  );
  assert.deepEqual(
    Object.keys(msgProps.referencedAttachments?.items?.properties || {}).sort(),
    [...attRuleKeys].sort(),
    'ChatMessage.referencedAttachments.items properties must match isValidAttachmentItem allowed keys'
  );

  // UploadedFile entity parity with server/uploadSubsystem.ts saveDurableUploadRecord
  const uploadedFileProps = blueprint.entities.UploadedFile?.properties;
  assert.ok(uploadedFileProps, 'UploadedFile entity must exist in blueprint');
  const expectedUploadedFileKeys = [
    'id',
    'originalName',
    'diskFilename',
    'mimeType',
    'extension',
    'size',
    'formattedSize',
    'status',
    'uploadedAt',
    'expiresAt',
    'conversationId',
    'userId',
    'isPermanent',
    'storageProvider',
    'storagePath',
    'storageBucket',
    'storageEncoding',
    'storedSize',
    'storageChecksum',
    'isImage',
    'dimensions',
    'extraction',
    'extractionsByLang',
    'lastUpdated'
  ];
  assert.deepEqual(
    Object.keys(uploadedFileProps).sort(),
    [...expectedUploadedFileKeys].sort(),
    'UploadedFile blueprint properties must match saveDurableUploadRecord fields'
  );
});

test('RM-102: runtime chatStorageService serializers produce payloads conforming to firestore.rules bounds and allowed keys', () => {
  const rules = fs.readFileSync(RULES_PATH, 'utf8');
  const msgAllowed = new Set(
    extractHasOnlyList(
      rules,
      /function\s+isValidMessagePayload\(data\)\s*\{\s*return\s+data\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
    )
  );
  const altAllowed = new Set(
    extractHasOnlyList(
      rules,
      /function\s+isValidAlternativeItem\(alt\)\s*\{[\s\S]*?alt\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
    )
  );
  const attAllowed = new Set(
    extractHasOnlyList(
      rules,
      /function\s+isValidAttachmentItem\(att\)\s*\{[\s\S]*?att\.keys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/
    )
  );

  const sanitizedAtt = serializeAttachmentForStorage({
    id: 'att-runtime-1',
    name: 'spec.pdf',
    originalName: 'spec.pdf',
    size: 4096,
    formattedSize: '4.0 KB',
    type: 'application/pdf',
    mimeType: 'application/pdf',
    extension: 'PDF',
    isImage: false,
    status: 'ready',
    storageProvider: 'supabase',
    storagePath: 'user-1/spec.pdf',
    bucket: 'orvix-attachments',
    chatId: 'chat-1',
    userId: 'user-1',
    uploadedAt: '2026-12-04T10:00:00.000Z',
    expiresAt: Date.now() + 60_000,
    isCloud: true,
    extraction: {
      text: 'X'.repeat(90_000),
      base64: 'SHOULD_BE_STRIPPED',
      dataUrl: 'SHOULD_BE_STRIPPED',
      data: 'SHOULD_BE_STRIPPED',
      previewUrl: 'SHOULD_BE_STRIPPED',
      pages: Array.from({ length: 20 }, (_, i) => ({ page: i + 1 })),
      slides: Array.from({ length: 20 }, (_, i) => ({ slide: i + 1 }))
    }
  });

  for (const key of Object.keys(sanitizedAtt)) {
    assert.ok(attAllowed.has(key), `Attachment key "${key}" must be allowed in firestore.rules`);
  }
  assert.ok(sanitizedAtt.extraction);
  for (const forbiddenKey of ['base64', 'dataUrl', 'data', 'previewUrl', 'buffer', 'file', 'blob']) {
    assert.equal(forbiddenKey in sanitizedAtt.extraction, false);
  }
  assert.ok(sanitizedAtt.extraction.text.length <= MAX_ATTACHMENT_EXTRACTION_BYTES + 100);
  assert.ok(sanitizedAtt.extraction.pages.length <= 15);
  assert.ok(sanitizedAtt.extraction.slides.length <= 15);

  const sanitizedMsg = sanitizeMessageForStorage({
    id: 'msg-runtime-1',
    sender: 'assistant',
    content: 'A'.repeat(120_000),
    alternatives: [
      {
        id: 'alt-1',
        content: 'B'.repeat(110_000),
        provider: 'groq',
        modelUsed: 'llama-3.3-70b',
        isError: true,
        failedPrompt: 'Retry prompt',
        failedProvider: 'groq',
        canSwitchProvider: true,
        errorCode: 'RATE_LIMITED',
        status: 429,
        httpStatus: 429,
        suggestedProviders: ['gemini', 'openrouter'],
        referencedAttachments: [sanitizedAtt]
      }
    ]
  });

  assert.equal(sanitizedMsg.wasTruncated, true);
  assert.equal(typeof sanitizedMsg.originalByteLength, 'number');
  assert.ok(sanitizedMsg.originalByteLength >= 120_000);
  assert.equal(sanitizedMsg.alternatives[0].wasTruncated, true);
  assert.ok(sanitizedMsg.alternatives[0].originalByteLength >= 110_000);

  const firestorePayload = buildFirestoreMessagePayload(sanitizedMsg);
  for (const key of Object.keys(firestorePayload)) {
    assert.ok(msgAllowed.has(key), `Message payload key "${key}" must be allowed in firestore.rules`);
  }
  assert.ok(firestorePayload.content.length <= MAX_FIRESTORE_MESSAGE_BYTES);
  assert.ok(Array.isArray(firestorePayload.alternatives) && firestorePayload.alternatives.length === 1);
  for (const key of Object.keys(firestorePayload.alternatives[0])) {
    assert.ok(altAllowed.has(key), `Alternative key "${key}" must be allowed in firestore.rules`);
  }

  // Verify sanitizeExtractionForStorage ignores null
  assert.equal(sanitizeExtractionForStorage(null), null);
});

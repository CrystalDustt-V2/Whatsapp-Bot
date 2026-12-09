import { proto } from '@whiskeysockets/baileys';
import * as protobuf from 'protobufjs/minimal';

export const AUDIO_STICKER_MESSAGE_FIELD = 134;
export const STICKER_PREMIUM_FIELD = 24;
export const STICKER_EMOJIS_FIELD = 25;
export const STICKER_EMBEDDED_AUDIO_FIELD = 26;

export interface SoundStickerMessageContent extends proto.Message.IStickerMessage {
  premium?: number | null;
  emojis?: string | null;
  audioMessage?: proto.Message.IAudioMessage | null;
}

export interface AudioStickerWrapper {
  message?: (proto.IMessage & { stickerMessage?: SoundStickerMessageContent | null }) | null;
}

export interface ExtendedWAMessageContent extends proto.IMessage {
  audioStickerMessage?: AudioStickerWrapper | null;
}

export interface PendingSoundStickerAttachment {
  audioBytes?: Uint8Array | Buffer;
  audioMessage?: proto.Message.IAudioMessage;
  premium?: number;
  emojis?: string;
}

type StoredPendingEntry = {
  audioBytes: Buffer;
  premium: number;
  emojis: string;
  encHash: string | null;
  createdAt: number;
};

const ATTACHMENT_SYMBOL = Symbol.for('crystaldust.sound_sticker.attachment');
const pendingWeak = new WeakMap<object, StoredPendingEntry>();
const pendingByEncHash = new Map<string, StoredPendingEntry>();
const MAX_PENDING_ENTRIES = 256;
const PENDING_TTL_MS = 10 * 60 * 1000;

let isPatched = false;

type WireField = {
  fieldNum: number;
  wireType: number;
  start: number;
  end: number;
  varintVal?: number;
  val: Uint8Array;
};

function scanWireFields(buf: Uint8Array, startPos = 0, endPos = buf.length): WireField[] {
  const fields: WireField[] = [];
  const slice = startPos === 0 && endPos === buf.length ? buf : buf.subarray(startPos, endPos);
  const scanner = protobuf.Reader.create(slice);

  while (scanner.pos < scanner.len) {
    const start = scanner.pos;
    const tag = scanner.uint32();
    const fieldNum = tag >>> 3;
    const wireType = tag & 7;

    if (wireType === 0) {
      const valStart = scanner.pos;
      scanner.skipType(0);
      const val = slice.subarray(valStart, scanner.pos);
      let varintVal: number | undefined;
      if (val.length <= 4 || (val.length === 5 && (val[4] & 0xf0) === 0)) {
        varintVal = protobuf.Reader.create(val).uint32();
      }
      fields.push({
        fieldNum,
        wireType,
        start,
        end: scanner.pos,
        varintVal,
        val,
      });
    } else if (wireType === 2) {
      const subLen = scanner.uint32();
      const valStart = scanner.pos;
      const valEnd = Math.min(scanner.len, valStart + subLen);
      scanner.pos = valEnd;
      fields.push({
        fieldNum,
        wireType,
        start,
        end: scanner.pos,
        val: slice.subarray(valStart, valEnd),
      });
    } else {
      scanner.skipType(wireType);
      fields.push({
        fieldNum,
        wireType,
        start,
        end: scanner.pos,
        val: slice.subarray(start, scanner.pos),
      });
    }
  }

  return fields;
}

function prunePendingCache(): void {
  const now = Date.now();
  for (const [key, entry] of pendingByEncHash) {
    if (now - entry.createdAt > PENDING_TTL_MS) {
      pendingByEncHash.delete(key);
    }
  }
  while (pendingByEncHash.size > MAX_PENDING_ENTRIES) {
    const oldest = pendingByEncHash.keys().next().value;
    if (oldest === undefined) break;
    pendingByEncHash.delete(oldest);
  }
}

/**
 * Attaches Sound Sticker audio/emoji/premium wire metadata to a standard `stickerMessage`
 * object so Baileys' send path keeps `mediatype="sticker"` while the protobuf encoder
 * rewrites the wire payload into top-level field 134 (`audioStickerMessage`).
 */
export function registerPendingSoundSticker(
  stickerMessage: proto.Message.IStickerMessage,
  attachment: PendingSoundStickerAttachment
): StoredPendingEntry {
  const audioBytes = attachment.audioBytes
    ? Buffer.from(attachment.audioBytes)
    : attachment.audioMessage
      ? Buffer.from(proto.Message.AudioMessage.encode(attachment.audioMessage).finish())
      : Buffer.alloc(0);

  if (!audioBytes.length) {
    throw new Error('Sound sticker attachment requires non-empty audio bytes or AudioMessage');
  }

  const prev = pendingWeak.get(stickerMessage) || (stickerMessage as any)[ATTACHMENT_SYMBOL];
  if (prev?.encHash && pendingByEncHash.get(prev.encHash) === prev) {
    pendingByEncHash.delete(prev.encHash);
  }

  const encHash = stickerMessage.fileEncSha256
    ? Buffer.from(stickerMessage.fileEncSha256).toString('hex')
    : null;

  const entry: StoredPendingEntry = {
    audioBytes,
    premium: attachment.premium ?? 0,
    emojis: attachment.emojis || '🔊',
    encHash,
    createdAt: Date.now(),
  };

  pendingWeak.set(stickerMessage, entry);
  try {
    Object.defineProperty(stickerMessage, ATTACHMENT_SYMBOL, {
      value: entry,
      enumerable: false,
      configurable: true,
    });
  } catch {
    // WeakMap lookup remains active if object is non-extensible.
  }

  if (encHash) {
    pendingByEncHash.delete(encHash);
    pendingByEncHash.set(encHash, entry);
    prunePendingCache();
  }

  return entry;
}

export function unregisterPendingSoundSticker(
  stickerMessage: proto.Message.IStickerMessage | null | undefined,
  entry?: StoredPendingEntry | null
): void {
  if (!stickerMessage || typeof stickerMessage !== 'object') return;
  const current = entry || pendingWeak.get(stickerMessage) || (stickerMessage as any)[ATTACHMENT_SYMBOL];
  pendingWeak.delete(stickerMessage);
  try {
    delete (stickerMessage as any)[ATTACHMENT_SYMBOL];
  } catch {
    // Ignore read-only properties.
  }
  if (current?.encHash && pendingByEncHash.get(current.encHash) === current) {
    pendingByEncHash.delete(current.encHash);
  }
}

function lookupPendingAttachment(stickerMessage: proto.Message.IStickerMessage | null | undefined): StoredPendingEntry | null {
  if (!stickerMessage || typeof stickerMessage !== 'object') return null;

  const direct = (stickerMessage as any)[ATTACHMENT_SYMBOL] || pendingWeak.get(stickerMessage);
  if (direct) {
    if (Date.now() - direct.createdAt <= PENDING_TTL_MS) {
      return direct;
    }
    unregisterPendingSoundSticker(stickerMessage, direct);
  }

  if (stickerMessage.fileEncSha256) {
    const encHash = Buffer.from(stickerMessage.fileEncSha256).toString('hex');
    const cached = pendingByEncHash.get(encHash);
    if (cached) {
      if (Date.now() - cached.createdAt <= PENDING_TTL_MS) {
        return cached;
      }
      pendingByEncHash.delete(encHash);
    }
  }

  return null;
}

function cloneOmitting<T extends Record<string, any>>(obj: T, omitted: Set<string>): T {
  const clone = Object.create(Object.getPrototypeOf(obj) || Object.prototype);
  for (const key of Object.keys(obj)) {
    if (!omitted.has(key)) {
      clone[key] = obj[key];
    }
  }
  return clone;
}

/**
 * Patches Baileys' compiled WAProto Message and StickerMessage encoders/decoders
 * so WhatsApp Sound Stickers (top-level field 134 wrapping a StickerMessage with
 * fields 24 premium, 25 emojis, and 26 AudioMessage) serialize and deserialize cleanly
 * without modifying node_modules.
 */
export function ensureSoundStickerProtoPatch(): void {
  if (isPatched) return;
  isPatched = true;

  const MessageProto = proto.Message as unknown as {
    encode: (message: any, writer?: protobuf.Writer) => protobuf.Writer;
    decode: (reader: protobuf.Reader | Uint8Array, length?: number) => any;
    fromObject: (object: Record<string, any>) => any;
    toObject: (message: any, options?: protobuf.IConversionOptions) => Record<string, any>;
    FutureProofMessage: typeof proto.Message.FutureProofMessage;
    AudioMessage: typeof proto.Message.AudioMessage;
    StickerMessage: {
      encode: (message: any, writer?: protobuf.Writer) => protobuf.Writer;
      decode: (reader: protobuf.Reader | Uint8Array, length?: number) => any;
      fromObject: (object: Record<string, any>) => any;
      toObject: (message: any, options?: protobuf.IConversionOptions) => Record<string, any>;
    };
  };

  const StickerProto = MessageProto.StickerMessage;
  const originalStickerEncode = StickerProto.encode;

  function writeStickerWithAudioFields(
    writer: protobuf.Writer,
    sticker: SoundStickerMessageContent,
    attachment?: StoredPendingEntry | null
  ): void {
    writer.uint32((26 << 3) | 2).fork();
    const cleanSticker = cloneOmitting(sticker, new Set(['premium', 'emojis', 'audioMessage']));
    originalStickerEncode.call(StickerProto, cleanSticker, writer);

    const premium = attachment?.premium ?? sticker.premium;
    const emojis = attachment?.emojis ?? sticker.emojis;
    const audioBytes =
      attachment?.audioBytes ||
      (sticker.audioMessage ? Buffer.from(MessageProto.AudioMessage.encode(sticker.audioMessage).finish()) : null);

    if (premium != null) {
      writer.uint32((STICKER_PREMIUM_FIELD << 3) | 0).uint32(Number(premium) >>> 0);
    }
    if (emojis) {
      writer.uint32((STICKER_EMOJIS_FIELD << 3) | 2).string(String(emojis));
    }
    if (audioBytes && audioBytes.length > 0) {
      writer.uint32((STICKER_EMBEDDED_AUDIO_FIELD << 3) | 2).bytes(audioBytes);
    }
    writer.ldelim();
  }

  // 1. Patch proto.Message for field 134 (audioStickerMessage) and pending top-level sticker attachments
  const originalMessageEncode = MessageProto.encode;
  MessageProto.encode = function encodePatchedMessage(message: any, writer?: protobuf.Writer) {
    if (message && typeof message === 'object') {
      const pending = message.stickerMessage ? lookupPendingAttachment(message.stickerMessage) : null;
      if (pending) {
        const rest = cloneOmitting(message, new Set(['stickerMessage', 'audioStickerMessage']));
        const outWriter = originalMessageEncode.call(this, rest, writer);
        outWriter.uint32((AUDIO_STICKER_MESSAGE_FIELD << 3) | 2).fork();
        outWriter.uint32((1 << 3) | 2).fork();
        writeStickerWithAudioFields(outWriter, message.stickerMessage, pending);
        outWriter.ldelim();
        outWriter.ldelim();
        return outWriter;
      }

      if (message.audioStickerMessage?.message?.stickerMessage) {
        const innerMsg = message.audioStickerMessage.message;
        const rest = cloneOmitting(message, new Set(['audioStickerMessage']));
        const outWriter = originalMessageEncode.call(this, rest, writer);
        outWriter.uint32((AUDIO_STICKER_MESSAGE_FIELD << 3) | 2).fork();
        outWriter.uint32((1 << 3) | 2).fork();
        const innerRest = cloneOmitting(innerMsg, new Set(['stickerMessage']));
        originalMessageEncode.call(this, innerRest, outWriter);
        writeStickerWithAudioFields(outWriter, innerMsg.stickerMessage, null);
        outWriter.ldelim();
        outWriter.ldelim();
        return outWriter;
      }
    }

    const outWriter = originalMessageEncode.call(this, message, writer);
    if (message && message.audioStickerMessage != null) {
      MessageProto.FutureProofMessage.encode(
        message.audioStickerMessage,
        outWriter.uint32((AUDIO_STICKER_MESSAGE_FIELD << 3) | 2).fork()
      ).ldelim();
    }
    return outWriter;
  };

  const originalMessageDecode = MessageProto.decode;
  MessageProto.decode = function decodePatchedMessage(reader: protobuf.Reader | Uint8Array, length?: number) {
    let rawBuf: Uint8Array | null = null;
    let startPos = 0;
    let endPos = 0;
    if (reader instanceof Uint8Array) {
      rawBuf = reader;
      startPos = 0;
      endPos = length === undefined ? reader.length : length;
    } else if (reader && reader.buf instanceof Uint8Array) {
      rawBuf = reader.buf;
      startPos = reader.pos;
      endPos = length === undefined ? reader.len : reader.pos + length;
    }

    const decoded = originalMessageDecode.call(this, reader, length);

    try {
      if (rawBuf && endPos > startPos && endPos <= rawBuf.length) {
        const topFields = scanWireFields(rawBuf, startPos, endPos);
        const f134 = topFields.find((f) => f.fieldNum === AUDIO_STICKER_MESSAGE_FIELD && f.wireType === 2);
        if (f134) {
          decoded.audioStickerMessage = MessageProto.FutureProofMessage.decode(f134.val);
        }
      }
    } catch {
      // Preserve standard decoded fields if an unexpected payload uses tag 134 differently.
    }

    return decoded;
  };

  const originalMessageFromObject = MessageProto.fromObject;
  MessageProto.fromObject = function fromObjectPatchedMessage(object: Record<string, any>) {
    const decoded = originalMessageFromObject.call(this, object);
    if (object && object.audioStickerMessage != null) {
      decoded.audioStickerMessage = MessageProto.FutureProofMessage.fromObject(object.audioStickerMessage);
    }
    return decoded;
  };

  const originalMessageToObject = MessageProto.toObject;
  MessageProto.toObject = function toObjectPatchedMessage(message: any, options?: protobuf.IConversionOptions) {
    const obj = originalMessageToObject.call(this, message, options);
    if (message && message.audioStickerMessage != null) {
      obj.audioStickerMessage = MessageProto.FutureProofMessage.toObject(message.audioStickerMessage, options);
    }
    return obj;
  };

  // 2. Patch proto.Message.StickerMessage for fields 24 (premium), 25 (emojis), and 26 (embedded AudioMessage)
  StickerProto.encode = function encodePatchedSticker(message: any, writer?: protobuf.Writer) {
    const outWriter = originalStickerEncode.call(this, message, writer);
    if (message?.premium != null) {
      outWriter.uint32((STICKER_PREMIUM_FIELD << 3) | 0).uint32(Number(message.premium) >>> 0);
    }
    if (message?.emojis) {
      outWriter.uint32((STICKER_EMOJIS_FIELD << 3) | 2).string(String(message.emojis));
    }
    if (message?.audioMessage != null) {
      MessageProto.AudioMessage.encode(
        message.audioMessage,
        outWriter.uint32((STICKER_EMBEDDED_AUDIO_FIELD << 3) | 2).fork()
      ).ldelim();
    }
    return outWriter;
  };

  const originalStickerDecode = StickerProto.decode;
  StickerProto.decode = function decodePatchedSticker(reader: protobuf.Reader | Uint8Array, length?: number) {
    let rawBuf: Uint8Array | null = null;
    let startPos = 0;
    let endPos = 0;
    if (reader instanceof Uint8Array) {
      rawBuf = reader;
      startPos = 0;
      endPos = length === undefined ? reader.length : length;
    } else if (reader && reader.buf instanceof Uint8Array) {
      rawBuf = reader.buf;
      startPos = reader.pos;
      endPos = length === undefined ? reader.len : reader.pos + length;
    }

    const decoded = originalStickerDecode.call(this, reader, length);

    try {
      if (rawBuf && endPos > startPos && endPos <= rawBuf.length) {
        const fields = scanWireFields(rawBuf, startPos, endPos);
        for (const field of fields) {
          if (field.fieldNum === STICKER_PREMIUM_FIELD && field.wireType === 0) {
            decoded.premium = field.varintVal;
          } else if (field.fieldNum === STICKER_EMOJIS_FIELD && field.wireType === 2) {
            decoded.emojis = Buffer.from(field.val).toString('utf8');
          } else if (field.fieldNum === STICKER_EMBEDDED_AUDIO_FIELD && field.wireType === 2) {
            decoded.audioMessage = MessageProto.AudioMessage.decode(field.val);
          }
        }
      }
    } catch {
      // Ignore malformed trailing embedded audio without breaking normal sticker handling.
    }

    return decoded;
  };

  const originalStickerFromObject = StickerProto.fromObject;
  StickerProto.fromObject = function fromObjectPatchedSticker(object: Record<string, any>) {
    const decoded = originalStickerFromObject.call(this, object);
    if (object?.premium != null) decoded.premium = Number(object.premium);
    if (object?.emojis != null) decoded.emojis = String(object.emojis);
    if (object?.audioMessage != null) {
      decoded.audioMessage = MessageProto.AudioMessage.fromObject(object.audioMessage);
    }
    return decoded;
  };

  const originalStickerToObject = StickerProto.toObject;
  StickerProto.toObject = function toObjectPatchedSticker(message: any, options?: protobuf.IConversionOptions) {
    const obj = originalStickerToObject.call(this, message, options);
    if (message?.premium != null) obj.premium = message.premium;
    if (message?.emojis != null) obj.emojis = message.emojis;
    if (message?.audioMessage != null) {
      obj.audioMessage = MessageProto.AudioMessage.toObject(message.audioMessage, options);
    }
    return obj;
  };
}

/**
 * Recursively unwraps standard WhatsApp message wrappers plus audioStickerMessage (field 134).
 */
export function unwrapExtendedMessage(message?: proto.IMessage | null, depth = 0): proto.IMessage | undefined {
  if (!message || depth > 10) return undefined;

  const extended = message as ExtendedWAMessageContent;
  const wrapped =
    extended.deviceSentMessage?.message ||
    extended.viewOnceMessage?.message ||
    extended.viewOnceMessageV2?.message ||
    extended.viewOnceMessageV2Extension?.message ||
    extended.ephemeralMessage?.message ||
    extended.documentWithCaptionMessage?.message ||
    extended.editedMessage?.message ||
    extended.audioStickerMessage?.message;

  return wrapped ? unwrapExtendedMessage(wrapped, depth + 1) : message;
}

/**
 * Returns the inner StickerMessage (and optional embedded AudioMessage) from a normal
 * sticker or a WhatsApp Sound Sticker message.
 */
export function extractStickerAndAudio(
  message?: proto.IMessage | null
): { sticker: SoundStickerMessageContent; audio?: proto.Message.IAudioMessage } | null {
  const unwrapped = unwrapExtendedMessage(message);
  if (!unwrapped?.stickerMessage) return null;

  const sticker = unwrapped.stickerMessage as SoundStickerMessageContent;
  return {
    sticker,
    audio: sticker.audioMessage || undefined,
  };
}

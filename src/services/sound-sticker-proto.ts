import { proto } from '@whiskeysockets/baileys';
import * as protobuf from 'protobufjs/minimal';

export const AUDIO_STICKER_MESSAGE_FIELD = 134;
export const STICKER_EMBEDDED_AUDIO_FIELD = 26;

export interface SoundStickerMessageContent extends proto.Message.IStickerMessage {
  audioMessage?: proto.Message.IAudioMessage | null;
}

export interface AudioStickerWrapper {
  message?: (proto.IMessage & { stickerMessage?: SoundStickerMessageContent | null }) | null;
}

export interface ExtendedWAMessageContent extends proto.IMessage {
  audioStickerMessage?: AudioStickerWrapper | null;
}

let isPatched = false;

function readUnknownWireField(
  reader: protobuf.Reader,
  startPos: number,
  endPos: number,
  targetFieldId: number,
  targetWireType: number
): protobuf.Reader | null {
  const buf = reader.buf;
  const slice = typeof buf.subarray === 'function' ? buf.subarray(startPos, endPos) : buf.slice(startPos, endPos);
  const scanner = protobuf.Reader.create(slice);

  while (scanner.pos < scanner.len) {
    const tag = scanner.uint32();
    const fieldId = tag >>> 3;
    const wireType = tag & 7;

    if (fieldId === targetFieldId && wireType === targetWireType) {
      return scanner;
    }

    scanner.skipType(wireType);
  }

  return null;
}

/**
 * Patches Baileys' compiled WAProto Message and StickerMessage encoders/decoders
 * so WhatsApp Sound Stickers (top-level field 134 wrapping a StickerMessage with
 * embedded AudioMessage at field 26) serialize and deserialize cleanly without
 * modifying upstream node_modules files.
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

  // 1. Patch proto.Message for field 134 (audioStickerMessage: FutureProofMessage)
  const originalMessageEncode = MessageProto.encode;
  MessageProto.encode = function encodePatchedMessage(message: any, writer?: protobuf.Writer) {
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
    const r = reader instanceof protobuf.Reader ? reader : protobuf.Reader.create(reader);
    const startPos = r.pos;
    const endPos = length === undefined ? r.len : r.pos + length;
    const decoded = originalMessageDecode.call(this, r, length);

    try {
      const hit = readUnknownWireField(r, startPos, endPos, AUDIO_STICKER_MESSAGE_FIELD, 2);
      if (hit) {
        const subLen = hit.uint32();
        decoded.audioStickerMessage = MessageProto.FutureProofMessage.decode(hit, subLen);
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

  // 2. Patch proto.Message.StickerMessage for field 26 (embedded AudioMessage)
  const StickerProto = MessageProto.StickerMessage;

  const originalStickerEncode = StickerProto.encode;
  StickerProto.encode = function encodePatchedSticker(message: any, writer?: protobuf.Writer) {
    const outWriter = originalStickerEncode.call(this, message, writer);
    if (message && message.audioMessage != null) {
      MessageProto.AudioMessage.encode(
        message.audioMessage,
        outWriter.uint32((STICKER_EMBEDDED_AUDIO_FIELD << 3) | 2).fork()
      ).ldelim();
    }
    return outWriter;
  };

  const originalStickerDecode = StickerProto.decode;
  StickerProto.decode = function decodePatchedSticker(reader: protobuf.Reader | Uint8Array, length?: number) {
    const r = reader instanceof protobuf.Reader ? reader : protobuf.Reader.create(reader);
    const startPos = r.pos;
    const endPos = length === undefined ? r.len : r.pos + length;
    const decoded = originalStickerDecode.call(this, r, length);

    try {
      const hit = readUnknownWireField(r, startPos, endPos, STICKER_EMBEDDED_AUDIO_FIELD, 2);
      if (hit) {
        const subLen = hit.uint32();
        decoded.audioMessage = MessageProto.AudioMessage.decode(hit, subLen);
      }
    } catch {
      // Ignore malformed trailing embedded audio without breaking normal sticker handling.
    }

    return decoded;
  };

  const originalStickerFromObject = StickerProto.fromObject;
  StickerProto.fromObject = function fromObjectPatchedSticker(object: Record<string, any>) {
    const decoded = originalStickerFromObject.call(this, object);
    if (object && object.audioMessage != null) {
      decoded.audioMessage = MessageProto.AudioMessage.fromObject(object.audioMessage);
    }
    return decoded;
  };

  const originalStickerToObject = StickerProto.toObject;
  StickerProto.toObject = function toObjectPatchedSticker(message: any, options?: protobuf.IConversionOptions) {
    const obj = originalStickerToObject.call(this, message, options);
    if (message && message.audioMessage != null) {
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

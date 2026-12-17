/** Unified recall injection surface; kept as the public compatibility barrel. */

const TAG = "memhub_memory_context";
const NOTICE_TAG = "memhub_session_notice";

export const INJECTED_TAG_NAMES = [TAG, NOTICE_TAG] as const;

export {
  type CaptureOutcome,
  type InjectionOutcome,
  type InjectionResult,
  runRecallInjection,
  runRecallInjectionProcess,
} from "./auto-recall.js";
export {
  type AutoRecallReason,
  BLOCK_CHARACTERS,
  ITEM_CHARACTERS,
  MAX_INJECTED_MEMORIES,
} from "./recall-query.js";
export {
  neutralizeReservedTags,
  reservedTags,
  stripInjectedBlocks,
  writeDiagnostic,
} from "./recall-tags.js";

// Kept independent of API configuration so offline policy migrations can import it.
// Dead-letter destinations are not listed here: deadLetterQueueName() derives
// them from the source name, so there is a single spelling of each.
export const QUEUE_NAMES = {
  USFM_EXPORT: 'usfm-export',
  AI_SUGGESTIONS: 'ai-suggestions',
  DBL_INGEST_TEXT: 'dbl-ingest-text',
  DBL_INGEST_TEXT_PRIORITY: 'dbl-ingest-text-priority',
  USFM_IMPORT_MATERIALIZE: 'usfm-import-materialize',
} as const;

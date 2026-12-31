import { DEFAULT_WORKFLOW } from '@/domains/projects/workflow-stages/workflow-stages.constants';

import type { StageCountRow } from './comments.repository';
import type { CommentStageSummary } from './comments.types';

import { isCommentableStage } from './comments.policy';

interface StageDescriptor {
  id: string;
  label: string;
  position: number;
}

const DEFAULT_STAGE_LABELS = new Map<string, { label: string; position: number }>(
  DEFAULT_WORKFLOW.map((s) => [s.defaultName, { label: s.displayName, position: s.position }])
);

function fallbackStageLabel(stageId: string): string {
  return stageId
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function buildStageDescriptorMap(
  projectStages: Array<{ defaultName: string; displayName: string; position: number }>
): Map<string, StageDescriptor> {
  const map = new Map<string, StageDescriptor>();
  const source = projectStages.length > 0 ? projectStages : DEFAULT_WORKFLOW;
  for (const { defaultName: id, displayName: label, position } of source) {
    map.set(id, { id, label, position });
  }
  return map;
}

export function resolveStageDescriptor(
  stageId: string,
  stageMap: Map<string, StageDescriptor>
): StageDescriptor {
  const existing = stageMap.get(stageId);
  if (existing) return existing;
  const fromDefault = DEFAULT_STAGE_LABELS.get(stageId);
  return {
    id: stageId,
    label: fromDefault?.label ?? fallbackStageLabel(stageId),
    position: fromDefault?.position ?? -1,
  };
}

export function buildStageSummaries(params: {
  currentStageId: string;
  stageMap: Map<string, StageDescriptor>;
  statusHistory: Array<{ status: string }>;
  countRows: StageCountRow[];
}): CommentStageSummary[] {
  const currentMeta = resolveStageDescriptor(params.currentStageId, params.stageMap);
  const countMap = new Map<string, StageCountRow>(
    params.countRows.map((row) => [row.workflowStage, row])
  );
  const candidateIds = new Set<string>([params.currentStageId]);
  for (const [id, stage] of params.stageMap) {
    if (isCommentableStage(id) && stage.position < currentMeta.position) {
      candidateIds.add(id);
    }
  }
  for (const { status } of params.statusHistory) {
    if (isCommentableStage(status)) candidateIds.add(status);
  }
  for (const row of params.countRows) {
    if (row.threadCount > 0) candidateIds.add(row.workflowStage);
  }

  const summaries: CommentStageSummary[] = [];
  for (const stageId of candidateIds) {
    const meta = resolveStageDescriptor(stageId, params.stageMap);
    const counts = countMap.get(stageId);
    summaries.push({
      id: stageId,
      label: meta.label,
      position: meta.position,
      isCurrent: stageId === params.currentStageId,
      threadCount: counts?.threadCount ?? 0,
      commentCount: counts?.commentCount ?? 0,
      openThreadCount: counts?.openThreadCount ?? 0,
    });
  }

  // Current stage first, followed by earlier stages ordered reverse-chronologically.
  summaries.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return b.position - a.position;
  });

  return summaries;
}

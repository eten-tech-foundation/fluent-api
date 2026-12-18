import { expect, it, vi } from 'vitest';

import {
  createDraftSync,
  createReviewDiscard,
  ReviewDraftSourceChanged,
} from './assets/review-edit-feedback.js';

function gate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function draftEditor({
  send,
  prepare,
  stillPreparing,
  refresh = async (ack) => ({ ...ack.values, ...ack }),
} = {}) {
  const item = {
    id: 'row',
    epoch: 'session',
    contentRevision: 1,
    status: 'unknown',
    reviewComment: 'A note',
  };
  const controls = { status: item.status, reviewComment: item.reviewComment };
  const stored = { ...controls };
  const feedback = vi.fn();
  const dirty = vi.fn();
  const commands = [];
  let focus;
  const sync = createDraftSync(item, {
    dirty,
    feedback,
    prepare,
    stillPreparing,
    values: () => ({ ...controls }),
    write(field, value, force) {
      if (!force && focus === field) return false;
      controls[field] = value;
      return true;
    },
    async send(body) {
      commands.push(body);
      await send?.(body);
      if (body.kind === 'revert') Object.assign(stored, { status: 'unknown', reviewComment: null });
      for (const field of Object.keys(controls))
        if (Object.hasOwn(body, field)) stored[field] = body[field];
      return {
        ...body,
        conflict: false,
        contentRevision: body.contentRevision + 1,
        values: { ...stored },
      };
    },
    refresh,
  });
  return {
    sync,
    item,
    controls,
    stored,
    feedback,
    dirty,
    commands,
    focus(field) {
      focus = field;
    },
    edit(field, value) {
      controls[field] = value;
      sync.schedule(field);
    },
  };
}

it.each(['revert', 'mark', 'mark-next'])(
  'keeps typing after a queued %s separate from earlier inputs',
  async (kind) => {
    const entered = gate();
    const response = gate();
    const { sync, edit, commands, controls, stored } = draftEditor({
      async send(body) {
        if (body.reviewComment === 'first') {
          entered.release();
          await response.promise;
        }
      },
    });
    edit('reviewComment', 'first');
    const first = sync.flush();
    await entered.promise;
    edit('status', 'allowed');
    const action = sync.command({ kind });
    edit('reviewComment', 'after click');
    response.release();
    expect(await first).toBe(true);
    expect(await action).toBe(true);
    expect(commands.map((body) => body.kind)).toEqual(['patch', 'patch', kind, 'patch']);
    expect(controls).toEqual({
      status: kind === 'revert' ? 'unknown' : 'allowed',
      reviewComment: 'after click',
    });
    expect(stored).toEqual(controls);
  }
);

it.each(['blur', 'disjoint', 'overlap', 'returned to original'])(
  'uses the displayed base for a focused edit after %s observation',
  async (mode) => {
    const { sync, edit, focus, controls, commands, feedback } = draftEditor();
    focus('reviewComment');
    sync.observe({
      contentRevision: 2,
      status: 'forbidden',
      reviewComment: mode === 'disjoint' ? 'A note' : 'B reply',
    });
    expect(controls).toEqual({ status: 'forbidden', reviewComment: 'A note' });
    if (mode === 'blur') {
      focus(undefined);
      sync.reconcile('reviewComment');
      expect(controls.reviewComment).toBe('B reply');
      expect(commands).toHaveLength(0);
      return;
    }
    edit('reviewComment', 'A quote');
    const comment = mode === 'returned to original' ? 'A note' : 'A quote';
    if (mode === 'returned to original') edit('reviewComment', comment);
    const overlapping = mode !== 'disjoint';
    expect(await sync.flush()).toBe(!overlapping);
    if (overlapping) {
      expect(commands).toHaveLength(0);
      expect(feedback).toHaveBeenLastCalledWith(
        expect.stringContaining('B reply'),
        true,
        true,
        false
      );
      expect(await sync.retry()).toBe(true);
    }
    expect(commands).toEqual([
      expect.objectContaining({ kind: 'patch', contentRevision: 2, reviewComment: comment }),
    ]);
    expect(commands[0]).not.toHaveProperty('status');
  }
);

it.each(['failed read', 'newer revision', 'lost receipt'])(
  'settles a draft independently of a %s',
  async (mode) => {
    const refresh = vi.fn(async (ack) => ({
      ...ack.values,
      contentRevision: ack.contentRevision + Number(mode === 'newer revision'),
      reviewComment: mode === 'newer revision' ? 'Peer comment' : ack.values.reviewComment,
    }));
    if (mode === 'failed read') refresh.mockRejectedValueOnce(new Error('GET failed'));
    const send = vi.fn();
    if (mode === 'lost receipt') send.mockRejectedValueOnce(new Error('POST reply lost'));
    const { sync, edit, controls, dirty, commands } = draftEditor({ send, refresh });
    edit('reviewComment', 'Local comment');
    expect(await sync.flush()).toBe(mode === 'newer revision');
    if (mode !== 'newer revision') {
      expect(dirty).toHaveBeenLastCalledWith(true);
      expect(await sync.retry()).toBe(true);
    }
    expect(commands).toHaveLength(mode === 'lost receipt' ? 2 : 1);
    if (mode === 'lost receipt') expect(commands[1]).toEqual(commands[0]);
    expect(refresh).toHaveBeenCalledTimes(mode === 'failed read' ? 2 : 1);
    expect(controls.reviewComment).toBe(
      mode === 'newer revision' ? 'Peer comment' : 'Local comment'
    );
    expect(dirty).toHaveBeenLastCalledWith(false);
  }
);

it.each(['before submitting', 'during a sibling patch'])(
  'preserves a comment returned to its original value %s through a 409',
  async (order) => {
    const reply = gate();
    const sent = gate();
    const { sync, edit, focus, controls, commands } = draftEditor({
      async send(body) {
        if (body.contentRevision !== 1) return;
        sent.release();
        await reply.promise;
        throw Object.assign(
          new Error(
            JSON.stringify({
              epoch: 'session',
              contentRevision: 2,
              values: { status: 'unknown', reviewComment: 'Peer comment' },
            })
          ),
          { status: 409 }
        );
      },
    });
    function returnToOriginal() {
      focus('reviewComment');
      edit('reviewComment', 'Changed locally');
      edit('reviewComment', 'A note');
    }
    const sibling = order === 'during a sibling patch';
    if (sibling) edit('status', 'allowed');
    else returnToOriginal();
    const first = sync.flush();
    await sent.promise;
    if (sibling) returnToOriginal();
    reply.release();
    expect(await first).toBe(false);
    expect(controls.reviewComment).toBe('A note');
    expect(commands).toHaveLength(1);
    if (!sibling) expect(commands[0]).toMatchObject({ reviewComment: 'A note' });
    expect(await sync.retry()).toBe(true);
    expect(commands).toHaveLength(sibling ? 3 : 2);
    expect(commands[1].mutationId).not.toBe(commands[0].mutationId);
    if (sibling) {
      expect(commands[1]).toMatchObject({ contentRevision: 2, status: 'allowed' });
      expect(commands[1]).not.toHaveProperty('reviewComment');
    }
    expect(commands.at(-1)).toMatchObject({
      contentRevision: sibling ? 3 : 2,
      reviewComment: 'A note',
    });
    expect(commands.at(-1)).not.toHaveProperty('status');
  }
);

it('requires a new decision before a queued revert can remove a newer peer edit', async () => {
  const received = gate();
  const reply = gate();
  const refresh = vi
    .fn(async (ack) => ({
      ...ack.values,
      contentRevision: ack.contentRevision,
    }))
    .mockImplementationOnce(async (ack) => {
      received.release();
      await reply.promise;
      return { ...ack.values, contentRevision: 3, reviewComment: 'Peer comment' };
    });
  const { sync, edit, commands, feedback } = draftEditor({ refresh });
  edit('reviewComment', 'Local comment');
  const first = sync.flush();
  await received.promise;
  const revert = sync.command({ kind: 'revert' });
  reply.release();
  expect(await first).toBe(false);
  expect(await revert).toBe(false);
  expect(commands).toHaveLength(1);
  expect(feedback).toHaveBeenLastCalledWith(
    expect.stringContaining('Peer comment'),
    true,
    true,
    false
  );
  expect(await sync.retry()).toBe(true);
  expect(commands).toHaveLength(2);
  expect(commands[1]).toMatchObject({ kind: 'revert', contentRevision: 3 });
});

it.each(['failed detail', 'intervening edit', 'current detail'])(
  'guards draft replacement during a %s',
  async (mode) => {
    const entered = gate();
    const replacement = gate();
    const { sync, edit, controls, commands, dirty } = draftEditor({
      send: vi.fn().mockRejectedValueOnce(new Error('No receipt')),
    });
    edit('reviewComment', 'A draft');
    expect(await sync.flush()).toBe(false);
    const report = vi.fn();
    const waiting = vi.fn();
    const discard = createReviewDiscard({
      generation: () => sync.generation,
      current: () => true,
      readSetup: async () => ({ contentRevision: 2 }),
      async readRow() {
        entered.release();
        await replacement.promise;
        if (mode === 'failed detail') throw new Error('GET failed');
        return { contentRevision: 2, reviewComment: 'Session comment', status: 'unknown' };
      },
      replace: sync.discard,
      report,
      waiting,
    });
    const load = discard.load();
    await entered.promise;
    expect(waiting).toHaveBeenLastCalledWith(true);
    expect(dirty).toHaveBeenLastCalledWith(true);
    if (mode === 'intervening edit') edit('reviewComment', 'A newer draft');
    replacement.release();
    await load;
    expect(waiting).toHaveBeenLastCalledWith(false);
    expect(commands).toHaveLength(1);
    if (mode === 'current detail') {
      expect(dirty).toHaveBeenLastCalledWith(false);
      expect(controls.reviewComment).toBe('Session comment');
      edit('status', 'allowed');
      expect(await sync.flush()).toBe(true);
      expect(commands[1]).toMatchObject({ status: 'allowed', contentRevision: 2 });
      expect(commands[1]).not.toHaveProperty('reviewComment');
    } else {
      expect(dirty).toHaveBeenLastCalledWith(true);
      expect(controls.reviewComment).toBe(mode === 'failed detail' ? 'A draft' : 'A newer draft');
      expect(report).toHaveBeenCalledWith(
        expect.stringContaining(
          mode === 'failed detail' ? 'Your draft is still here.' : 'You edited this row again.'
        )
      );
    }
  }
);

it('checks the current row before sending an edit queued during estimate preparation', async () => {
  const ready = gate();
  const { sync, edit, commands, controls, focus, stored } = draftEditor({
    prepare: () => ready.promise,
  });
  focus('reviewComment');
  edit('reviewComment', 'During estimate');
  const departure = sync.flush();
  expect(commands).toEqual([]);
  edit('reviewComment', 'Latest local text');
  stored.status = 'allowed';
  ready.release({ contentRevision: 2, status: 'allowed' });
  expect(await departure).toBe(true);
  expect(commands).toEqual([
    expect.objectContaining({ contentRevision: 2, reviewComment: 'Latest local text' }),
  ]);
  expect(commands[0]).not.toHaveProperty('status');
  expect(controls).toEqual({ status: 'allowed', reviewComment: 'Latest local text' });
});

it('keeps guarded departure waiting for the latest draft through peer preparation', async () => {
  let preparing = true;
  const { sync, edit, commands } = draftEditor({
    prepare: () => (preparing ? false : { contentRevision: 2 }),
    stillPreparing: () => preparing,
  });
  edit('reviewComment', 'Before settlement');
  const departure = sync.flush();
  expect(commands).toEqual([]);
  edit('reviewComment', 'After more typing');
  preparing = false;
  sync.resume();
  expect(await departure).toBe(true);
  expect(commands).toEqual([
    expect.objectContaining({ contentRevision: 2, reviewComment: 'After more typing' }),
  ]);
});

it.each(['read failure', 'missing observation'])(
  'releases guarded departure after %s and retains the edit for retry',
  async (failure) => {
    vi.useFakeTimers();
    try {
      const { sync, edit, commands, feedback, controls } = draftEditor({ prepare: () => false });
      edit('reviewComment', 'Local note');
      const departure = sync.flush();
      if (failure === 'read failure') sync.cancelPreparation();
      else await vi.advanceTimersByTimeAsync(15_000);
      expect(await departure).toBe(false);
      expect(commands).toEqual([]);
      expect(controls.reviewComment).toBe('Local note');
      expect(feedback).toHaveBeenLastCalledWith(
        expect.stringContaining('Retry sync'),
        true,
        false,
        false
      );
    } finally {
      vi.useRealTimers();
    }
  }
);

it('offers discard for a replaced source and sends no stale draft', async () => {
  let preparing = true;
  const { sync, edit, commands, feedback } = draftEditor({
    prepare: () => {
      if (preparing) return false;
      throw new ReviewDraftSourceChanged();
    },
    stillPreparing: () => preparing,
  });
  edit('reviewComment', 'Old source edit');
  const departure = sync.flush();
  preparing = false;
  sync.resume();
  expect(await departure).toBe(false);
  expect(commands).toEqual([]);
  expect(feedback).toHaveBeenLastCalledWith(
    expect.stringContaining('Discard your local edit'),
    false,
    true,
    false
  );
});

it.each(['commit', 'cancel'])(
  'waits for composition after draft preparation and resumes on %s',
  async (outcome) => {
    const ready = gate();
    const prepared = gate();
    const { sync, edit, commands, controls, dirty } = draftEditor({
      async prepare() {
        await ready.promise;
        prepared.release();
      },
    });
    edit('reviewComment', 'Earlier edit');
    const departure = sync.flush();
    const settled = vi.fn();
    void departure.then(settled);
    sync.beginComposition();
    controls.reviewComment = 'Earlier editかんじ';
    ready.release();
    await prepared.promise;
    await Promise.resolve();
    expect(commands).toEqual([]);
    expect(settled).not.toHaveBeenCalled();
    expect(dirty).toHaveBeenLastCalledWith(true);

    const final = outcome === 'commit' ? 'Earlier edit漢字' : 'Earlier edit';
    controls.reviewComment = final;
    sync.endComposition(outcome === 'commit' ? '漢字' : '');
    expect(await departure).toBe(true);
    expect(commands).toEqual([expect.objectContaining({ reviewComment: final })]);
    expect(dirty).toHaveBeenLastCalledWith(false);
  }
);

it.each(['commit', 'same-value commit', 'cancel'])(
  'defers a Revert reset through composition and %s',
  async (outcome) => {
    const response = gate();
    const read = gate();
    const { sync, controls, commands, focus } = draftEditor({
      send: () => response.promise,
      async refresh(ack) {
        read.release();
        return { ...ack.values, contentRevision: ack.contentRevision };
      },
    });
    const revert = sync.command({ kind: 'revert' });
    focus('reviewComment');
    sync.beginComposition();
    controls.reviewComment = 'A noteかんじ';
    response.release();
    await read.promise;
    expect(controls.reviewComment).toBe('A noteかんじ');
    expect(commands.map((command) => command.kind)).toEqual(['revert']);

    const final = outcome === 'commit' ? 'A note漢字' : 'A note';
    controls.reviewComment = final;
    sync.endComposition(outcome === 'cancel' ? '' : final);
    expect(await revert).toBe(true);
    expect(controls.reviewComment).toBe(outcome === 'cancel' ? null : final);
    expect(commands.map((command) => command.kind)).toEqual(
      outcome === 'cancel' ? ['revert'] : ['revert', 'patch']
    );
  }
);

it('keeps a canceled composition pristine and retains ordinary type-and-erase intent', async () => {
  const { sync, edit, controls, commands, dirty } = draftEditor();
  sync.beginComposition();
  controls.reviewComment = 'A noteかんじ';
  const departure = sync.flush();
  expect(sync.hasLocalIntent).toBe(false);
  expect(dirty).toHaveBeenLastCalledWith(true);
  controls.reviewComment = 'A note';
  sync.endComposition('');
  expect(await departure).toBe(true);
  expect(commands).toEqual([]);
  expect(dirty).toHaveBeenLastCalledWith(false);

  edit('reviewComment', 'A note123');
  edit('reviewComment', 'A note');
  expect(await sync.flush()).toBe(true);
  expect(commands).toEqual([expect.objectContaining({ reviewComment: 'A note', touched: true })]);
});

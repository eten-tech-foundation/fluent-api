import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AquiferResourceDetails,
  AquiferResourceSearchItem,
} from '@/lib/services/aquifer/aquifer.types';

import { getResource, searchAllResources } from '@/lib/services/aquifer/aquifer.client';
import { ErrorCode, ok } from '@/lib/types';

import { extractAquiferAsset } from './translation-resources.manifest-summary';
import { getPrepareOfflineManifest } from './translation-resources.service';
import { searchEnumeration } from './translation-resources.test-fixtures';

vi.mock('@/lib/services/aquifer/aquifer.client', () => ({
  getResource: vi.fn(),
  searchAllResources: vi.fn(),
}));

const DEEP_NESTING_DEPTH = 20_000;

function makeSearchHit(
  id: number,
  mediaType: 'Text' | 'Image' | 'Audio',
  localizedName = `Resource ${id}`
): AquiferResourceSearchItem {
  return {
    id,
    name: localizedName,
    localizedName,
    mediaType,
    languageCode: 'eng',
    grouping: {
      type: mediaType === 'Text' ? 'Guide' : 'Images',
      name: mediaType === 'Text' ? 'Translation Notes' : 'Reference Images',
      collectionCode: mediaType === 'Text' ? 'UWTranslationNotes' : 'AquiferImages',
    },
  };
}

function makeDeepNestedObject(depth: number): Record<string, unknown> {
  let node: Record<string, unknown> = { leaf: 'deep' };
  for (let index = 0; index < depth; index += 1) {
    node = { child: node };
  }
  return node;
}

function makeDeepNestedArray(depth: number): unknown[] {
  let node: unknown[] = ['deep'];
  for (let index = 0; index < depth; index += 1) {
    node = [node];
  }
  return node;
}

describe('translation-resources non-recursive asset extraction (#537)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    'extracts shallow media after deeply nested unrelated content without stack overflow (includeContent=%s)',
    async (includeContent) => {
      const imageHit = makeSearchHit(603, 'Image', 'Deep Sibling Image');
      const audioHit = makeSearchHit(604, 'Audio', 'Deep Sibling Audio');
      const details603: AquiferResourceDetails = {
        id: 603,
        referenceId: 603,
        name: 'Deep Sibling Image',
        localizedName: 'Deep Sibling Image',
        content: {
          unrelated: makeDeepNestedObject(DEEP_NESTING_DEPTH),
          media: { url: 'https://cdn.example/maps/deep-sibling.png', size: 1536 },
        } as unknown as AquiferResourceDetails['content'],
        grouping: {
          type: 'Images',
          name: 'Reference Images',
          mediaType: 'Image',
          collectionCode: 'AquiferImages',
          licenseInfo: { title: 'Deep Image License' },
        },
      };
      const details604: AquiferResourceDetails = {
        id: 604,
        referenceId: 604,
        name: 'Deep Sibling Audio',
        localizedName: 'Deep Sibling Audio',
        content: {
          unrelated: makeDeepNestedArray(DEEP_NESTING_DEPTH),
          media: { href: 'https://cdn.example/audio/deep-sibling.mp3', size: 512 },
        } as unknown as AquiferResourceDetails['content'],
        grouping: {
          type: 'Images',
          name: 'Reference Images',
          mediaType: 'Audio',
          collectionCode: 'AquiferAudio',
          licenseInfo: null,
        },
      };

      vi.mocked(searchAllResources).mockImplementation(async (params) =>
        params.resourceType === 'Images'
          ? searchEnumeration([imageHit, audioHit])
          : searchEnumeration([])
      );
      vi.mocked(getResource).mockImplementation(async (id) =>
        ok(id === 603 ? details603 : details604)
      );
      const stringifySpy = vi.spyOn(JSON, 'stringify');

      const manifest = await getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent,
      });

      expect(manifest.ok).toBe(true);
      if (!manifest.ok) return;
      expect(stringifySpy).not.toHaveBeenCalled();
      expect(manifest.data.items).toHaveLength(2);
      expect(manifest.data.items[0]).toMatchObject({
        id: 'aquifer-603-image',
        bytesTotal: 1536,
        sourceUrl: 'https://cdn.example/maps/deep-sibling.png',
        fileExt: 'png',
        licenseInfo: { title: 'Deep Image License' },
      });
      expect(manifest.data.items[0]).not.toHaveProperty('serializedContent');
      expect(manifest.data.items[1]).toMatchObject({
        id: 'aquifer-604-audio',
        bytesTotal: 512,
        sourceUrl: 'https://cdn.example/audio/deep-sibling.mp3',
        fileExt: 'mp3',
        licenseInfo: null,
      });
      expect(manifest.data.items[1]).not.toHaveProperty('serializedContent');
      expect(manifest.data.totalBytes).toBe(2048);
    }
  );

  it('handles deeply nested assetless media and text content without uncaught stack overflow', async () => {
    const deepAssetless = makeDeepNestedObject(DEEP_NESTING_DEPTH);
    const details605: AquiferResourceDetails = {
      id: 605,
      referenceId: 605,
      name: 'Deep Assetless Image',
      localizedName: 'Deep Assetless Image',
      content: deepAssetless as unknown as AquiferResourceDetails['content'],
      grouping: {
        type: 'Images',
        name: 'Reference Images',
        mediaType: 'Image',
        collectionCode: 'AquiferImages',
        licenseInfo: { title: 'Assetless License' },
      },
    };
    const details702: AquiferResourceDetails = {
      id: 702,
      referenceId: 702,
      name: 'Deep Text Note',
      localizedName: 'Deep Text Note',
      content: deepAssetless as unknown as AquiferResourceDetails['content'],
      grouping: {
        type: 'Guide',
        name: 'Translation Notes',
        mediaType: 'Text',
        collectionCode: 'UWTranslationNotes',
      },
    };

    vi.mocked(searchAllResources).mockImplementation(async (params) =>
      params.resourceType === 'Images'
        ? searchEnumeration([makeSearchHit(605, 'Image')])
        : searchEnumeration([])
    );
    vi.mocked(getResource).mockResolvedValue(ok(details605));
    const stringifySpy = vi.spyOn(JSON, 'stringify');

    const mediaManifest = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });

    expect(mediaManifest.ok).toBe(true);
    if (!mediaManifest.ok) return;
    expect(stringifySpy).not.toHaveBeenCalled();
    expect(mediaManifest.data.items[0]).toMatchObject({
      id: 'aquifer-605-image',
      bytesTotal: 0,
      sourceUrl: undefined,
      fileExt: 'json',
      licenseInfo: { title: 'Assetless License' },
    });

    vi.mocked(searchAllResources).mockImplementation(async (params) =>
      params.resourceCollectionCode === 'UWTranslationNotes'
        ? searchEnumeration([makeSearchHit(702, 'Text')])
        : searchEnumeration([])
    );
    vi.mocked(getResource).mockResolvedValue(ok(details702));

    const textManifest = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });

    if (textManifest.ok) {
      expect(textManifest.data.items[0]?.bytesTotal).toBeGreaterThan(0);
    } else {
      expect(textManifest.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(textManifest.error.message).toContain('702');
    }
  });

  it('preserves baseline pre-order DFS multiple-asset precedence and cycle safety', () => {
    expect(
      extractAquiferAsset({
        url: 'https://cdn.example/root.jpg',
        nested: { url: 'https://cdn.example/nested.jpg', size: 1 },
      })
    ).toEqual({ url: 'https://cdn.example/root.jpg' });

    expect(
      extractAquiferAsset({
        primary: { file: { url: 'https://cdn.example/primary.jpg', size: 100 } },
        secondary: { url: 'https://cdn.example/secondary.jpg', size: 200 },
      })
    ).toEqual({ url: 'https://cdn.example/primary.jpg', size: 100 });

    expect(
      extractAquiferAsset([
        { nested: { url: 'https://cdn.example/first.jpg', size: 10 } },
        { url: 'https://cdn.example/second.jpg', size: 20 },
      ])
    ).toEqual({ url: 'https://cdn.example/first.jpg', size: 10 });

    const shared: Record<string, unknown> = { label: 'shared' };
    shared.self = shared;
    expect(
      extractAquiferAsset({
        a: shared,
        b: shared,
        media: { url: 'https://cdn.example/after-dag.jpg', size: 5 },
      })
    ).toEqual({ url: 'https://cdn.example/after-dag.jpg', size: 5 });
  });
});

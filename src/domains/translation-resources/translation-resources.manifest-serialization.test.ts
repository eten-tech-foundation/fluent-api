import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  AquiferResourceDetails,
  AquiferResourceSearchItem,
} from '@/lib/services/aquifer/aquifer.types';

import { getResource, searchAllResources } from '@/lib/services/aquifer/aquifer.client';
import { ErrorCode, ok } from '@/lib/types';

import { getPrepareOfflineManifest } from './translation-resources.service';
import { searchEnumeration } from './translation-resources.test-fixtures';

vi.mock('@/lib/services/aquifer/aquifer.client', () => ({
  getResource: vi.fn(),
  searchAllResources: vi.fn(),
}));

function makeSearchHit(
  id: number,
  mediaType: 'Text' | 'Image' | 'Audio',
  overrides: Partial<AquiferResourceSearchItem> = {}
): AquiferResourceSearchItem {
  return {
    id,
    name: `Resource ${id}`,
    localizedName: `Resource ${id}`,
    mediaType,
    languageCode: 'eng',
    grouping: {
      type: mediaType === 'Text' ? 'Guide' : 'Images',
      name: mediaType === 'Text' ? 'Translation Notes' : 'Reference Images',
      collectionCode: mediaType === 'Text' ? 'UWTranslationNotes' : 'AquiferImages',
    },
    ...overrides,
  };
}

function makeCircularObject(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const circular: Record<string, unknown> = { ...extra };
  circular.self = circular;
  return circular;
}

describe('translation-resources manifest selective serialization (#537)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([false, true])(
    'skips JSON serialization for media-only items with valid URLs and unrelated non-serializable content (includeContent=%s)',
    async (includeContent) => {
      const imageHit = makeSearchHit(601, 'Image', { localizedName: 'Map of Mark 1' });
      const audioHit = makeSearchHit(602, 'Audio', { localizedName: 'Audio Clip' });

      const throwingToJson = {
        toJSON() {
          throw new Error('media-only item must not serialize unrelated content');
        },
      };
      const circularSibling = makeCircularObject({ label: 'unrelated-cycle' });

      const details601: AquiferResourceDetails = {
        id: 601,
        referenceId: 601,
        name: 'Map of Mark 1',
        localizedName: 'Map of Mark 1',
        content: {
          url: 'https://cdn.example/maps/mark-1.png?sig=1',
          size: 4096,
          unrelated: throwingToJson,
        } as unknown as AquiferResourceDetails['content'],
        grouping: {
          type: 'Images',
          name: 'Reference Images',
          mediaType: 'Image',
          collectionCode: 'AquiferImages',
          licenseInfo: { title: 'CC BY-SA 4.0' },
        },
      };

      const details602: AquiferResourceDetails = {
        id: 602,
        referenceId: 602,
        name: 'Audio Clip',
        localizedName: 'Audio Clip',
        content: {
          // Circular sibling appears before the nested media object to verify cycle-safe URL extraction.
          unrelated: circularSibling,
          media: {
            url: 'https://cdn.example/audio/mark-1.mp3',
            size: 2048,
          },
        } as unknown as AquiferResourceDetails['content'],
        grouping: {
          type: 'Images',
          name: 'Reference Images',
          mediaType: 'Audio',
          collectionCode: 'AquiferAudio',
          licenseInfo: { title: 'Audio License' },
        },
      };

      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceType === 'Images') {
          return searchEnumeration([imageHit, audioHit]);
        }
        return searchEnumeration([]);
      });
      vi.mocked(getResource).mockImplementation(async (id) => {
        if (id === 601) return ok(details601);
        if (id === 602) return ok(details602);
        return ok(details601);
      });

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
      expect(getResource).toHaveBeenCalledTimes(2);
      expect(manifest.data.items).toHaveLength(2);

      const [imageItem, audioItem] = manifest.data.items;
      expect(imageItem).toMatchObject({
        id: 'aquifer-601-image',
        kind: 'image',
        bytesTotal: 4096,
        sourceUrl: 'https://cdn.example/maps/mark-1.png?sig=1',
        fileExt: 'png',
        licenseInfo: { title: 'CC BY-SA 4.0' },
      });
      expect(imageItem).not.toHaveProperty('serializedContent');

      expect(audioItem).toMatchObject({
        id: 'aquifer-602-audio',
        kind: 'audio',
        bytesTotal: 2048,
        sourceUrl: 'https://cdn.example/audio/mark-1.mp3',
        fileExt: 'mp3',
        licenseInfo: { title: 'Audio License' },
      });
      expect(audioItem).not.toHaveProperty('serializedContent');
      expect(manifest.data.totalBytes).toBe(6144);
    }
  );

  it.each([false, true])(
    'returns typed AQUIFER_SERVICE_UNAVAILABLE without throwing when genuinely needed text content cannot be serialized (includeContent=%s)',
    async (includeContent) => {
      const textHit = makeSearchHit(701, 'Text', { localizedName: 'Broken Note' });
      const unserializableTextDetails: AquiferResourceDetails = {
        id: 701,
        referenceId: 701,
        name: 'Broken Note',
        localizedName: 'Broken Note',
        content: makeCircularObject({
          tiptap: { type: 'doc', content: [] },
        }) as unknown as AquiferResourceDetails['content'],
        grouping: {
          type: 'Guide',
          name: 'Translation Notes',
          mediaType: 'Text',
          collectionCode: 'UWTranslationNotes',
          licenseInfo: { title: 'CC BY-SA 4.0' },
        },
      };

      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceCollectionCode === 'UWTranslationNotes') {
          return searchEnumeration([textHit]);
        }
        return searchEnumeration([]);
      });
      vi.mocked(getResource).mockResolvedValue(ok(unserializableTextDetails));

      const manifest = await getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent,
      });

      expect(manifest.ok).toBe(false);
      if (manifest.ok) return;

      expect(manifest.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
      expect(manifest.error.message).toContain('701');
      expect(getResource).toHaveBeenCalledTimes(1);
    }
  );

  it.each([false, true])(
    'explicitly falls back to re-fetching when a settled media-only lookup is followed by a text row for the same id (includeContent=%s)',
    async (includeContent) => {
      const details801: AquiferResourceDetails = {
        id: 801,
        referenceId: 801,
        name: 'Mixed Resource',
        localizedName: 'Mixed Resource',
        content: {
          url: 'https://cdn.example/mixed/diagram.png',
          size: 3000,
          tiptap: { type: 'doc', content: [{ type: 'paragraph', text: 'Mixed body' }] },
        },
        grouping: {
          type: 'Guide',
          name: 'Mixed',
          mediaType: 'Text',
          collectionCode: 'UWTranslationWords',
          licenseInfo: { title: 'Mixed License' },
        },
      };

      vi.mocked(searchAllResources).mockImplementation(async (params) => {
        if (params.resourceCollectionCode === 'UWTranslationNotes') {
          return searchEnumeration([makeSearchHit(801, 'Image', { localizedName: 'First Media' })]);
        }
        if (params.resourceCollectionCode === 'UWTranslationWords') {
          return searchEnumeration([
            makeSearchHit(801, 'Text', { localizedName: 'Fallback Text' }),
          ]);
        }
        if (params.resourceCollectionCode === 'UWTranslationQuestions') {
          return searchEnumeration([makeSearchHit(801, 'Text', { localizedName: 'Cached Text' })]);
        }
        if (params.resourceType === 'Images') {
          return searchEnumeration([
            makeSearchHit(801, 'Image', { localizedName: 'Cached Media' }),
          ]);
        }
        return searchEnumeration([]);
      });
      vi.mocked(getResource).mockResolvedValue(ok(details801));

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

      // 1st fetch: media-only (no text serialization, raw content discarded).
      // 2nd fetch: explicit fallback when TW text row genuinely needs text; TQ + Images reuse it.
      expect(getResource).toHaveBeenCalledTimes(2);
      expect(manifest.data.items).toHaveLength(4);

      const expectedSerialized = JSON.stringify(details801.content);
      const expectedTextBytes = new TextEncoder().encode(expectedSerialized).byteLength;

      const [firstMedia, fallbackText, cachedText, cachedMedia] = manifest.data.items;
      expect(firstMedia).toMatchObject({
        id: 'aquifer-801-image',
        kind: 'image',
        bytesTotal: 3000,
        sourceUrl: 'https://cdn.example/mixed/diagram.png',
        fileExt: 'png',
        licenseInfo: { title: 'Mixed License' },
      });
      expect(firstMedia).not.toHaveProperty('serializedContent');

      expect(fallbackText).toMatchObject({
        id: 'aquifer-801-text',
        kind: 'text',
        bytesTotal: expectedTextBytes,
        sourceUrl: undefined,
        fileExt: 'json',
        licenseInfo: { title: 'Mixed License' },
        ...(includeContent ? { serializedContent: expectedSerialized } : {}),
      });
      if (!includeContent) {
        expect(fallbackText).not.toHaveProperty('serializedContent');
      }

      expect(cachedText).toMatchObject({
        id: 'aquifer-801-text',
        kind: 'text',
        bytesTotal: expectedTextBytes,
        licenseInfo: { title: 'Mixed License' },
        ...(includeContent ? { serializedContent: expectedSerialized } : {}),
      });
      expect(cachedMedia).toMatchObject({
        id: 'aquifer-801-image',
        kind: 'image',
        bytesTotal: 3000,
        sourceUrl: 'https://cdn.example/mixed/diagram.png',
        licenseInfo: { title: 'Mixed License' },
      });
      expect(manifest.data.totalBytes).toBe(3000 * 2 + expectedTextBytes * 2);
    }
  );

  it('fails closed with typed error if the explicit media-to-text fallback encounters unserializable text content', async () => {
    const details802: AquiferResourceDetails = {
      id: 802,
      referenceId: 802,
      name: 'Valid URL Broken Text',
      localizedName: 'Valid URL Broken Text',
      content: {
        url: 'https://cdn.example/mixed/valid.png',
        size: 1024,
        unrelated: makeCircularObject(),
      } as unknown as AquiferResourceDetails['content'],
      grouping: {
        type: 'Guide',
        name: 'Mixed',
        mediaType: 'Text',
        collectionCode: 'UWTranslationWords',
      },
    };

    vi.mocked(searchAllResources).mockImplementation(async (params) => {
      if (params.resourceCollectionCode === 'UWTranslationNotes') {
        return searchEnumeration([makeSearchHit(802, 'Image')]);
      }
      if (params.resourceCollectionCode === 'UWTranslationWords') {
        return searchEnumeration([makeSearchHit(802, 'Text')]);
      }
      return searchEnumeration([]);
    });
    vi.mocked(getResource).mockResolvedValue(ok(details802));

    const manifest = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: false,
    });

    expect(manifest.ok).toBe(false);
    if (manifest.ok) return;

    expect(manifest.error.code).toBe(ErrorCode.AQUIFER_SERVICE_UNAVAILABLE);
    expect(manifest.error.message).toContain('802');
    expect(getResource).toHaveBeenCalledTimes(2);
  });

  it('shares one fallback fetch across concurrent text rows after a settled media-only lookup', async () => {
    const details803: AquiferResourceDetails = {
      id: 803,
      referenceId: 803,
      name: 'Shared Fallback',
      localizedName: 'Shared Fallback',
      content: {
        url: 'https://cdn.example/mixed/shared.png',
        size: 1024,
        tiptap: {
          type: 'doc',
          content: [{ type: 'paragraph', text: 'Shared fallback body' }],
        },
      },
      grouping: {
        type: 'Guide',
        name: 'Mixed',
        mediaType: 'Text',
        collectionCode: 'UWTranslationWords',
        licenseInfo: { title: 'Shared License' },
      },
    };

    vi.mocked(searchAllResources).mockImplementation(async (params) => {
      if (params.resourceCollectionCode === 'UWTranslationNotes') {
        return searchEnumeration([makeSearchHit(803, 'Image')]);
      }
      if (params.resourceCollectionCode === 'UWTranslationWords') {
        return searchEnumeration([
          makeSearchHit(803, 'Text'),
          makeSearchHit(803, 'Text'),
          makeSearchHit(803, 'Text'),
        ]);
      }
      return searchEnumeration([]);
    });
    vi.mocked(getResource)
      .mockResolvedValueOnce(ok(details803))
      .mockImplementationOnce(async () => {
        await Promise.resolve();
        return ok(details803);
      });

    const manifest = await getPrepareOfflineManifest({
      projectId: 10,
      languageCode: 'eng',
      bookCode: 'MRK',
      startChapter: 1,
      endChapter: 1,
      includeContent: true,
    });

    expect(manifest.ok).toBe(true);
    if (!manifest.ok) return;
    expect(getResource).toHaveBeenCalledTimes(2);
    expect(manifest.data.items).toHaveLength(4);
    expect(manifest.data.items.slice(1).every((item) => item.kind === 'text')).toBe(true);
    expect(manifest.data.items.slice(1).every((item) => item.serializedContent !== undefined)).toBe(
      true
    );
  });
});

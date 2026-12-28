import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAquiferResourceInFlight } from '@/lib/services/aquifer/aquifer.client';

import { getPrepareOfflineManifest } from './translation-resources.service';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function parseDetailId(url: string): number | undefined {
  const match = /\/resources\/(\d+)$/.exec(url);
  return match ? Number(match[1]) : undefined;
}

describe('translation-resources manifest derived summary contract (#537)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    clearAquiferResourceInFlight();
  });

  afterEach(() => {
    clearAquiferResourceInFlight();
  });

  it.each([false, true])(
    'reuses per-kind compact summaries across text, image, and audio rows while deferring media inspection until needed and preserving parity (includeContent=%s)',
    async (includeContent) => {
      const detailCalls = new Map<number, number>();
      const details201 = {
        id: 201,
        referenceId: 201,
        name: 'Shared Resource',
        localizedName: 'Shared Resource',
        content: {
          url: 'https://cdn.example/maps/mark-1.png?sig=1',
          size: 4096,
          thumbnailUrl: 'https://cdn.example/maps/mark-1-thumb.png',
          caption: 'Map caption',
          attribution: 'Map credit',
          tiptap: { type: 'doc', content: [{ type: 'paragraph', text: 'Shared note + map' }] },
        },
        grouping: {
          type: 'Guide',
          name: 'Translation Notes',
          mediaType: 'Text',
          collectionCode: 'UWTranslationNotes',
          licenseInfo: { title: 'CC BY-SA 4.0' },
        },
        language: { id: 1, code: 'eng', displayName: 'English', scriptDirection: 'LTR' },
      };
      const details202 = {
        id: 202,
        referenceId: 202,
        name: 'Media Without Extension',
        localizedName: 'Media Without Extension',
        content: { url: 'https://cdn.example/media/clip?token=abc' },
        grouping: {
          type: 'Images',
          name: 'Media',
          mediaType: 'Audio',
          collectionCode: 'AquiferMedia',
        },
      };
      const details203 = {
        id: 203,
        referenceId: 203,
        name: 'Assetless Resource',
        localizedName: 'Assetless Resource',
        content: [{ tiptap: { type: 'doc', content: [] } }],
        grouping: {
          type: 'Images',
          name: 'Images',
          mediaType: 'Image',
          collectionCode: 'AquiferImages',
          licenseInfo: null,
        },
      };
      const detailsById: Record<number, unknown> = {
        201: details201,
        202: details202,
        203: details203,
      };

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/resources/search')) {
          const collection = url.searchParams.get('ResourceCollectionCode');
          const resourceType = url.searchParams.get('ResourceType');
          const items =
            collection === 'UWTranslationNotes'
              ? [
                  {
                    id: 201,
                    name: 'Fallback TN Label',
                    localizedName: '',
                    mediaType: 'Text',
                    languageCode: 'eng',
                    grouping: {
                      type: 'Guide',
                      name: 'Translation Notes',
                      collectionCode: 'UWTranslationNotes',
                    },
                  },
                ]
              : resourceType === 'StudyNotes'
                ? [
                    {
                      id: 201,
                      name: 'Raw Commentary Name',
                      localizedName: 'Study Note Label',
                      mediaType: 'Text',
                      languageCode: 'eng',
                      grouping: {
                        type: 'StudyNotes',
                        name: 'Bible Commentary',
                        collectionCode: 'CustomStudyCollection',
                      },
                    },
                  ]
                : resourceType === 'Images'
                  ? [
                      {
                        id: 201,
                        name: 'map',
                        localizedName: 'Map of Mark 1',
                        mediaType: 'Image',
                        languageCode: 'eng',
                        grouping: {
                          type: 'Images',
                          name: 'Reference Images',
                          collectionCode: 'AquiferImages',
                        },
                      },
                      {
                        id: 202,
                        name: 'clip',
                        localizedName: 'Audio Clip',
                        mediaType: 'Audio',
                        languageCode: 'eng',
                        grouping: {
                          type: 'Images',
                          name: 'Reference Images',
                          collectionCode: 'AquiferAudio',
                        },
                      },
                      {
                        id: 202,
                        name: 'img',
                        localizedName: 'Image Without Ext',
                        mediaType: 'Image',
                        languageCode: 'eng',
                        grouping: {
                          type: 'Images',
                          name: 'Reference Images',
                          collectionCode: 'AquiferImages',
                        },
                      },
                      {
                        id: 203,
                        name: 'empty',
                        localizedName: 'Assetless Image',
                        mediaType: 'Image',
                        languageCode: 'eng',
                        grouping: {
                          type: 'Images',
                          name: 'Reference Images',
                          collectionCode: 'AquiferImages',
                        },
                      },
                    ]
                  : [];

          return jsonResponse({
            totalItemCount: items.length,
            returnedItemCount: items.length,
            offset: 0,
            items,
          });
        }

        const id = parseDetailId(url.pathname);
        if (id !== undefined && detailsById[id]) {
          detailCalls.set(id, (detailCalls.get(id) ?? 0) + 1);
          return jsonResponse(detailsById[id]);
        }
        return jsonResponse({ message: 'unexpected' }, 404);
      });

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

      // Text rows (TN + StudyNotes) share one text-only fetch without media traversal;
      // the later synthetic Images row for id 201 performs a single media fallback.
      // Same-kind media rows (202 Audio + Image, 203 Image) each fetch once.
      expect(detailCalls.get(201)).toBe(2);
      expect(detailCalls.get(202)).toBe(1);
      expect(detailCalls.get(203)).toBe(1);

      const expectedSerialized201 = JSON.stringify(details201.content);
      const expectedTextBytes201 = new TextEncoder().encode(expectedSerialized201).byteLength;

      expect(manifest.data.items).toHaveLength(6);
      const [tnRow, studyRow, image201Row, audio202Row, image202Row, assetless203Row] =
        manifest.data.items;

      expect(tnRow).toEqual({
        id: 'aquifer-201-text',
        tier: 2,
        kind: 'text',
        resourceName: 'Translation Notes',
        label: 'Fallback TN Label',
        required: true,
        removable: false,
        bytesTotal: expectedTextBytes201,
        sourceUrl: undefined,
        fileExt: 'json',
        aquiferContentId: 201,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        collectionCode: 'UWTranslationNotes',
        resourceType: 'Guide',
        licenseInfo: { title: 'CC BY-SA 4.0' },
        ...(includeContent ? { serializedContent: expectedSerialized201 } : {}),
      });

      expect(studyRow).toEqual({
        id: 'aquifer-201-text',
        tier: 3,
        kind: 'text',
        resourceName: 'Bible Commentary',
        label: 'Study Note Label',
        required: false,
        removable: true,
        bytesTotal: expectedTextBytes201,
        sourceUrl: undefined,
        fileExt: 'json',
        aquiferContentId: 201,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        collectionCode: 'CustomStudyCollection',
        resourceType: 'StudyNotes',
        licenseInfo: { title: 'CC BY-SA 4.0' },
        ...(includeContent ? { serializedContent: expectedSerialized201 } : {}),
      });

      expect(image201Row).toEqual({
        id: 'aquifer-201-image',
        tier: 3,
        kind: 'image',
        resourceName: 'Reference Images',
        label: 'Map of Mark 1',
        required: false,
        removable: true,
        bytesTotal: 4096,
        sourceUrl: 'https://cdn.example/maps/mark-1.png?sig=1',
        fileExt: 'png',
        aquiferContentId: 201,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        collectionCode: 'AquiferImages',
        resourceType: 'Images',
        licenseInfo: { title: 'CC BY-SA 4.0' },
      });
      expect(image201Row).not.toHaveProperty('serializedContent');

      expect(audio202Row).toMatchObject({
        id: 'aquifer-202-audio',
        kind: 'audio',
        bytesTotal: 0,
        sourceUrl: 'https://cdn.example/media/clip?token=abc',
        fileExt: 'mp3',
        collectionCode: 'AquiferAudio',
        resourceType: 'Images',
      });
      expect(audio202Row).not.toHaveProperty('serializedContent');
      expect(audio202Row).not.toHaveProperty('licenseInfo');

      expect(image202Row).toMatchObject({
        id: 'aquifer-202-image',
        kind: 'image',
        bytesTotal: 0,
        sourceUrl: 'https://cdn.example/media/clip?token=abc',
        fileExt: 'jpg',
      });
      expect(image202Row).not.toHaveProperty('serializedContent');

      expect(assetless203Row).toMatchObject({
        id: 'aquifer-203-image',
        kind: 'image',
        bytesTotal: 0,
        sourceUrl: undefined,
        fileExt: 'json',
        licenseInfo: null,
      });
      expect(assetless203Row).not.toHaveProperty('serializedContent');

      expect(manifest.data.totalBytes).toBe(expectedTextBytes201 * 2 + 4096);
    }
  );

  it('coalesces concurrent includeContent=false and includeContent=true requests without leaking serializedContent into metadata-only output', async () => {
    const detailCalls = new Map<number, number>();
    const textDetails = {
      id: 301,
      referenceId: 301,
      name: 'Faith',
      localizedName: 'Faith',
      content: [{ tiptap: { type: 'doc', content: [{ type: 'paragraph', text: 'Body text' }] } }],
      grouping: {
        type: 'Dictionary',
        name: 'Translation Words',
        mediaType: 'Text',
        collectionCode: 'UWTranslationWords',
        licenseInfo: { title: 'TW License' },
      },
    };
    const imageDetails = {
      id: 302,
      referenceId: 302,
      name: 'Map',
      localizedName: 'Map',
      content: { url: 'https://cdn.example/map.jpg', size: 2048 },
      grouping: {
        type: 'Images',
        name: 'Reference Images',
        mediaType: 'Image',
        collectionCode: 'AquiferImages',
        licenseInfo: { title: 'Image License' },
      },
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/resources/search')) {
        const collection = url.searchParams.get('ResourceCollectionCode');
        const resourceType = url.searchParams.get('ResourceType');
        const items =
          collection === 'UWTranslationWords'
            ? [
                {
                  id: 301,
                  name: 'Faith',
                  localizedName: 'Faith',
                  mediaType: 'Text',
                  languageCode: 'eng',
                  grouping: {
                    type: 'Dictionary',
                    name: 'Translation Words',
                    collectionCode: 'UWTranslationWords',
                  },
                },
              ]
            : resourceType === 'Images'
              ? [
                  {
                    id: 302,
                    name: 'Map',
                    localizedName: 'Map',
                    mediaType: 'Image',
                    languageCode: 'eng',
                    grouping: {
                      type: 'Images',
                      name: 'Reference Images',
                      collectionCode: 'AquiferImages',
                    },
                  },
                ]
              : [];
        return jsonResponse({
          totalItemCount: items.length,
          returnedItemCount: items.length,
          offset: 0,
          items,
        });
      }

      const id = parseDetailId(url.pathname);
      if (id === 301 || id === 302) {
        detailCalls.set(id, (detailCalls.get(id) ?? 0) + 1);
        return jsonResponse(id === 301 ? textDetails : imageDetails);
      }
      return jsonResponse({ message: 'unexpected' }, 404);
    });

    const [metadataOnly, withContent] = await Promise.all([
      getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent: false,
      }),
      getPrepareOfflineManifest({
        projectId: 10,
        languageCode: 'eng',
        bookCode: 'MRK',
        startChapter: 1,
        endChapter: 1,
        includeContent: true,
      }),
    ]);

    expect(metadataOnly.ok).toBe(true);
    expect(withContent.ok).toBe(true);
    if (!metadataOnly.ok || !withContent.ok) return;

    expect(detailCalls.get(301)).toBe(1);
    expect(detailCalls.get(302)).toBe(1);

    for (const item of metadataOnly.data.items) {
      expect(item).not.toHaveProperty('serializedContent');
    }
    expect(withContent.data.items[0]?.serializedContent).toBe(JSON.stringify(textDetails.content));
    expect(withContent.data.items[1]).not.toHaveProperty('serializedContent');

    const strippedWithContent = {
      ...withContent.data,
      items: withContent.data.items.map(({ serializedContent: _ignored, ...rest }) => rest),
    };
    expect(strippedWithContent).toEqual(metadataOnly.data);
  });
});

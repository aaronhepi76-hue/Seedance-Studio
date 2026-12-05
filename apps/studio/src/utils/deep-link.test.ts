import { describe, expect, it } from 'vitest';
import {
  decodeBase64UrlUtf8,
  decodeDeepLinkImport,
  encodeBase64UrlUtf8,
  encodeDeepLinkImport,
  parseStudioUrlParams,
} from './deep-link';

describe('Deep-Link & Share-Intake URL Utilities', () => {
  it('round-trips UTF-8 strings including CJK and emoji via base64url', () => {
    const sample = 'INT. 渋谷スクランブル交差点 - 夜\n\nMAYU\n雨の中、24fpsで撮影開始 🎬';
    const encoded = encodeBase64UrlUtf8(sample);
    expect(encoded).not.toMatch(/[+/=]/);
    expect(decodeBase64UrlUtf8(encoded)).toBe(sample);
  });

  it('decodes JSON import payloads and preserves title, screenplay, format, and targetModel', () => {
    const param = encodeDeepLinkImport({
      title: 'Midnight Express',
      screenplay: 'INT. TRAIN - NIGHT\n\nA whistle echoes.',
      format: 'fountain',
      targetModel: 'seedance-2.5',
    });

    const parsed = decodeDeepLinkImport(param);
    expect(parsed).toEqual({
      title: 'Midnight Express',
      screenplay: 'INT. TRAIN - NIGHT\n\nA whistle echoes.',
      format: 'fountain',
      targetModel: 'seedance-2.5',
    });
  });

  it('decodes plain screenplay text and extracts Fountain Title header', () => {
    const plain = 'Title: RAINY ROOFTOP\n\nEXT. ROOFTOP - NIGHT\n\nThunder cracks.';
    const param = encodeDeepLinkImport(plain);
    const parsed = decodeDeepLinkImport(param);
    expect(parsed.title).toBe('RAINY ROOFTOP');
    expect(parsed.screenplay).toBe(plain);
    expect(parsed.format).toBe('auto');
  });

  it('parses /?import=, /?project=, /?shared=, /?imported=1, and /?pair= query strings', () => {
    const imp = encodeDeepLinkImport({
      title: 'Kimi Mobile Script',
      screenplay: 'INT. CAFE - DAY\n\nCoffee steams.',
    });
    const res1 = parseStudioUrlParams(`?import=${imp}&pair=654321`);
    expect(res1.importPayload?.title).toBe('Kimi Mobile Script');
    expect(res1.pairCode).toBe('654321');
    expect(res1.parseError).toBeUndefined();

    const res2 = parseStudioUrlParams('?project=proj_abc&shared=intake_99&imported=1');
    expect(res2.projectId).toBe('proj_abc');
    expect(res2.sharedId).toBe('intake_99');
    expect(res2.wasImportedFlag).toBe(true);

    const res3 = parseStudioUrlParams('?import=%%%not-valid-base64%%%');
    expect(res3.importPayload).toBeUndefined();
    expect(res3.parseError).toContain('Failed to decode deep-link import');
  });

  it('M6-T3 regression: supports ?projectId= fallback while preserving ?project= precedence', () => {
    expect(parseStudioUrlParams('?projectId=proj_mobile_42').projectId).toBe('proj_mobile_42');
    expect(
      parseStudioUrlParams('?project=proj_primary&projectId=proj_fallback').projectId
    ).toBe('proj_primary');
  });

  it('M6-T3 regression: countBundleTools handles array and Gemini/Antigravity bucketed tool shapes', async () => {
    const { countBundleTools } = await import('../views/PlatformPluginsView');
    expect(countBundleTools([{ name: 'a' }, { name: 'b' }])).toBe(2);
    expect(
      countBundleTools({
        tools: [{ functionDeclarations: [{ name: 't1' }, { name: 't2' }, { name: 't3' }] }],
      })
    ).toBe(3);
    expect(countBundleTools(null)).toBe(0);
  });
});

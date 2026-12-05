import { describe, expect, it } from 'vitest';
import { tokenizeSeedancePrompt } from './PromptHighlighter';

describe('PromptHighlighter Seedance tokenizer', () => {
  it('classifies [24 hours later] and numeric titles as tok-subtitle while keeping time beats as tok-time', () => {
    const prompt =
      '[0-4s] @Image 1 walks in [24 hours later] [3 DAYS EARLIER] [4.5 - 8.0s] (synth bass) <rain> {Hello.} End state: rain fades. @WhiteModel 1 @白模 1 Shot 1:';
    const segments = tokenizeSeedancePrompt(prompt);

    const byText = (txt: string) => segments.find((s) => s.text === txt);

    expect(byText('[0-4s]')?.className).toBe('tok-time');
    expect(byText('[4.5 - 8.0s]')?.className).toBe('tok-time');
    expect(byText('End state:')?.className).toBe('tok-time');
    expect(byText('Shot 1:')?.className).toBe('tok-time');

    expect(byText('[24 hours later]')?.className).toBe('tok-subtitle');
    expect(byText('[3 DAYS EARLIER]')?.className).toBe('tok-subtitle');

    expect(byText('@Image 1')?.className).toBe('tok-ref');
    expect(byText('@WhiteModel 1')?.className).toBe('tok-ref');
    expect(byText('@白模 1')?.className).toBe('tok-ref');

    expect(byText('(synth bass)')?.className).toBe('tok-music');
    expect(byText('<rain>')?.className).toBe('tok-sfx');
    expect(byText('{Hello.}')?.className).toBe('tok-dialogue');
  });
});

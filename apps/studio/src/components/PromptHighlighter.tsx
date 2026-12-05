import React from 'react';

interface HighlightSegment {
  text: string;
  className?: string;
}

const TOKEN_PATTERN =
  /(@(?:Image|Video|Audio|WhiteModel|白模)\s*\d+|\[\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?s?\]|\bShot\s+\d+:|\bEnd\s+state:|\([^()\n]+\)|<[^<>\n]+>|\{[^{}\n]+\}|\[[^\[\]\n]+\])/g;

export function tokenizeSeedancePrompt(prompt: string): HighlightSegment[] {
  const segments: HighlightSegment[] = [];
  let lastIndex = 0;

  for (const match of prompt.matchAll(TOKEN_PATTERN)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ text: prompt.slice(lastIndex, idx) });
    }
    const tok = match[0];
    let className: string | undefined;
    if (tok.startsWith('@')) {
      className = 'tok-ref';
    } else if (/^(?:Shot\s+\d+:|End\s+state:|\[\d+(?:\.\d+)?\s*-\s*\d+(?:\.\d+)?s?\])$/.test(tok)) {
      className = 'tok-time';
    } else if (tok.startsWith('(')) {
      className = 'tok-music';
    } else if (tok.startsWith('<')) {
      className = 'tok-sfx';
    } else if (tok.startsWith('{')) {
      className = 'tok-dialogue';
    } else if (tok.startsWith('[')) {
      className = 'tok-subtitle';
    }
    segments.push({ text: tok, className });
    lastIndex = idx + tok.length;
  }

  if (lastIndex < prompt.length) {
    segments.push({ text: prompt.slice(lastIndex) });
  }

  return segments;
}

export interface PromptHighlighterProps {
  prompt: string;
  emptyPlaceholder?: string;
}

export const PromptHighlighter: React.FC<PromptHighlighterProps> = ({
  prompt,
  emptyPlaceholder = 'Click "Compile Prompt" to generate the Seedance multimodal prompt.',
}) => {
  if (!prompt.trim()) {
    return <div className="prompt-box muted">{emptyPlaceholder}</div>;
  }

  const segments = tokenizeSeedancePrompt(prompt);

  return (
    <div className="prompt-box" data-testid="compiled-prompt-display">
      {segments.map((seg, i) =>
        seg.className ? (
          <span key={i} className={seg.className}>
            {seg.text}
          </span>
        ) : (
          <React.Fragment key={i}>{seg.text}</React.Fragment>
        )
      )}
    </div>
  );
};

import { describe, expect, it } from 'vitest';
import {
  buildVisualBible,
  detectScreenplayFormat,
  parseFdx,
  parseFountain,
  parseScreenplay,
} from '../index.js';
import { decodeXmlEntities } from './xml-lite.js';

const FULL_FOUNTAIN_FIXTURE = `Title: NEON COMPASS
Credit: Written by
Author:
    Elena Vance
    & Marco Chen
Draft date: 2026-12-02
Aspect Ratio: 21:9
Target Model: seedance-2.5

# Act I
= Mara discovers the brass compass in the rain.

/*
INT. CUT SCENE ONE - DAY

This entire scene is inside a boneyard block and must NOT shift scene numbers.

INT. CUT SCENE TWO - NIGHT

Still boneyard.
*/

INT. RAIN-SLICK ALLEY - NIGHT #1A#

...where the carnival waits in neon mist.

!EXPLOSION ROCKS THE HALLWAY
Shards of glass scatter across wet pavement.

[[Director note: keep camera low and steady.
  
Still inside the same note after a 2-space blank line.]]

@McCLANE (V.O.)
We don't have much *time* left, **partner** — _move_!
  
Still the same dialogue block after a two-space blank line.

@辛弃疾 (O.S.) ^
(whispering)
醉里挑灯看剑。

~Soft midnight rain falls on steel

.SNIPER SCOPE #2#

A red laser dot glides across the *unclosed emphasis line

He keeps walking, keeping "literal" quotes and \\*escaped stars\\*.

> THE END <

CUT TO:

CUT TO: 

===

> FADE OUT.
`;

const SAMPLE_FDX_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<FinalDraft DocumentType="Script" Template="No" Version="4">
  <TitlePage>
    <Content>
      <Paragraph><Text>MIDNIGHT SIGNAL</Text></Paragraph>
      <Paragraph><Text>Written by</Text></Paragraph>
      <Paragraph><Text>A. Rivera</Text></Paragraph>
    </Content>
  </TitlePage>
  <TagData>
    <TagCategories>
      <TagCategory Id="cat1" Name="Cast Members"/>
      <TagCategory Id="cat2" Name="Props"/>
      <TagCategory Id="cat3" Name="Sound"/>
    </TagCategories>
    <TagDefinitions>
      <TagDefinition CatId="cat1" Id="def1" Label="MARA"/>
      <TagDefinition CatId="cat2" Id="def2" Label="Brass Compass"/>
      <TagDefinition CatId="cat3" Id="def3" Label="Distant Siren"/>
    </TagDefinitions>
    <Tags>
      <Tag Number="1"><TagDefId>def2</TagDefId></Tag>
    </Tags>
  </TagData>
  <PageLayout PageWidth="850" PageHeight="1100"/>
  <Content>
    <Paragraph Type="New Act"><Text>ACT ONE</Text></Paragraph>
    <Paragraph Type="Scene Heading" Number="1" StartsNewPage="Yes">
      <SceneProperties Length="1 3/8" Page="1" Title="Rooftop Exchange">
        <SceneArcBeats>
          <SceneArcBeat Name="MARA">Commits to the mission</SceneArcBeat>
        </SceneArcBeats>
      </SceneProperties>
      <Text>EXT. ROOFTOP HELIPAD - NIGHT</Text>
      <ScriptNote><Paragraph><Text>Shoot wide anamorphic</Text></Paragraph></ScriptNote>
    </Paragraph>
    <Paragraph Type="Action">
      <Text Style="Bold+Italic" RevisionID="Blue" TagNumber="1">Mara opens the Brass Compass as thunder rolls.</Text>
    </Paragraph>
    <Paragraph Type="Shot"><Text>CLOSE ON THE COMPASS NEEDLE</Text></Paragraph>
    <Paragraph>
      <DualDialogue>
        <Paragraph Type="Character"><Text>MARA</Text></Paragraph>
        <Paragraph Type="Dialogue"><Text>Hold the frequency!</Text></Paragraph>
        <Paragraph Type="Character"><Text>KAI (O.S.)</Text></Paragraph>
        <Paragraph Type="Dialogue"><Text>It's already locked!</Text></Paragraph>
      </DualDialogue>
    </Paragraph>
    <Paragraph Type="Scene Heading" Number="2" Omitted="Yes">
      <Text>OMITTED</Text>
    </Paragraph>
    <Paragraph Type="Scene Heading" Number="3">
      <SceneProperties Length="4/8" Page="2"/>
      <Text>INT. CONTROL ROOM - CONTINUOUS</Text>
    </Paragraph>
    <Paragraph Type="Lyrics"><Text>Static hums in F minor</Text></Paragraph>
  </Content>
</FinalDraft>`;

describe('F10 — Multi-Format Screenplay Parser (Fountain, FDX, Markdown, Plaintext)', () => {
  it('parses all 19 Fountain elements and satisfies Edge Cases E12–E16', () => {
    const ast = parseFountain(FULL_FOUNTAIN_FIXTURE);

    // Title Page + multiline + custom keys
    expect(ast.titlePage.title).toBe('NEON COMPASS');
    expect(ast.titlePage.authors).toEqual(['Elena Vance', 'Marco Chen']);
    expect(ast.titlePage.custom['Aspect Ratio']).toBe('21:9');

    // E16: Boneyard stripped cleanly across 2 scenes without shifting active scene count
    expect(ast.boneyardBlocks).toHaveLength(1);
    expect(ast.scenes).toHaveLength(2);
    expect(ast.scenes[0]?.sceneNumber).toBe('1A');
    expect(ast.scenes[1]?.sceneNumber).toBe('2');

    // E12: '...' ellipsis stays Action, while '.SNIPER SCOPE' is forced scene_heading
    const ellipsisEl = ast.elements.find((e) => e.text.includes('where the carnival waits'));
    expect(ellipsisEl?.type).toBe('action');
    const forcedHeading = ast.elements.find((e) => e.text === 'SNIPER SCOPE');
    expect(forcedHeading?.type).toBe('scene_heading');
    expect(forcedHeading?.forced).toBe(true);

    // E13: '!EXPLOSION ROCKS THE HALLWAY' is forced action even when followed immediately by another line
    const forcedAction = ast.elements.find((e) => e.text === 'EXPLOSION ROCKS THE HALLWAY');
    expect(forcedAction?.type).toBe('action');
    expect(forcedAction?.forced).toBe(true);

    // E14: '@McCLANE' and '@辛弃疾' preserve mixed-case and CJK while stripping '@'
    const mcclane = ast.elements.find((e) => e.type === 'character' && e.characterName === 'McCLANE');
    expect(mcclane?.forced).toBe(true);
    expect(mcclane?.characterExtensions).toEqual(['V.O.']);
    const cjkChar = ast.elements.find((e) => e.type === 'character' && e.characterName === '辛弃疾');
    expect(cjkChar?.isDualDialogue).toBe(true);
    expect(cjkChar?.dualDialogueGroupId).toBeDefined();
    expect(mcclane?.dualDialogueGroupId).toBe(cjkChar?.dualDialogueGroupId);

    // E15: 2-space blank line preserved inside single Dialogue element AND inside [[Note]]
    const mcclaneDialogue = ast.elements.find(
      (e) => e.type === 'dialogue' && e.characterName === 'McCLANE'
    );
    expect(mcclaneDialogue?.text).toContain('Still the same dialogue block');
    const noteEl = ast.elements.find((e) => e.type === 'note');
    expect(noteEl?.text).toContain('Still inside the same note');

    // E16: Unclosed *emphasis stays literal and does NOT bleed across double newline
    const unclosedLine = ast.elements.find((e) => e.text.includes('unclosed emphasis line'));
    expect(unclosedLine?.text).toContain('*unclosed');
    const nextLine = ast.elements.find((e) => e.text.includes('escaped stars'));
    expect(nextLine?.text).toContain('"literal"');
    expect(nextLine?.text).toContain('*escaped stars*');

    // Centered (> THE END <) beats Transition, trailing-space 'CUT TO: ' degrades to Action
    expect(ast.elements.some((e) => e.type === 'centered' && e.text === 'THE END')).toBe(true);
    expect(ast.elements.some((e) => e.type === 'transition' && e.text === 'CUT TO:')).toBe(true);
    expect(ast.elements.some((e) => e.type === 'action' && e.rawText === 'CUT TO: ')).toBe(true);
    expect(ast.elements.some((e) => e.type === 'transition' && e.forced && e.text === 'FADE OUT.')).toBe(true);
    expect(ast.elements.some((e) => e.type === 'page_break')).toBe(true);
    expect(ast.elements.some((e) => e.type === 'lyric')).toBe(true);
    expect(ast.elements.some((e) => e.type === 'section' && e.sectionDepth === 1)).toBe(true);
    expect(ast.elements.some((e) => e.type === 'synopsis')).toBe(true);
  });

  it('parses Final Draft .fdx XML with DualDialogue, OMITTED scenes, SceneProperties Length, TagData, ScriptNote & FidelityReport (E17)', () => {
    const ast = parseFdx(SAMPLE_FDX_FIXTURE);
    expect(ast.format).toBe('fdx');
    expect(ast.titlePage.title).toBe('MIDNIGHT SIGNAL');
    expect(ast.titlePage.authors).toEqual(['A. Rivera']);

    // 3 scenes total: 2 active + 1 OMITTED (preserving scene numbers 1, 2, 3)
    expect(ast.scenes).toHaveLength(3);
    expect(ast.scenes[0]?.fdxPageEighths).toBe(11); // 1 3/8 = 11/8
    expect(ast.scenes[0]?.directorNotes).toContain('Shoot wide anamorphic');
    expect(ast.scenes[1]?.omitted).toBe(true);
    expect(ast.scenes[1]?.sceneNumber).toBe('2');
    expect(ast.scenes[2]?.sceneNumber).toBe('3');
    expect(ast.scenes[2]?.fdxPageEighths).toBe(4);

    // Dual dialogue paired + lip-sync warning
    const dualChars = ast.elements.filter((e) => e.type === 'character' && e.isDualDialogue);
    expect(dualChars).toHaveLength(2);
    expect(dualChars[0]?.dualDialogueGroupId).toBe(dualChars[1]?.dualDialogueGroupId);
    expect(ast.warnings.some((w) => w.code === 'DUAL_DIALOGUE_LIPSYNC_CAUTION')).toBe(true);

    // TagData + Fidelity Report
    expect(ast.fdxTags.some((t) => t.label === 'Brass Compass' && t.sceneIds.includes('sc_01'))).toBe(true);
    expect(ast.fidelityReport?.revisionIdsFound).toContain('Blue');
    expect(ast.fidelityReport?.omittedScenesCount).toBe(1);
    expect(ast.fidelityReport?.dropped.some((d) => d.feature === 'PageLayout')).toBe(true);
    expect(ast.fidelityReport?.approximated.some((a) => a.feature === 'Shot')).toBe(true);
  });

  it('returns structured line/col XML error on malformed .fdx without crashing', () => {
    const badFdx = `<FinalDraft Version="4">\n  <Content>\n    <Paragraph><Text>Hi</Paragraph>\n  </Content>\n</FinalDraft>`;
    const ast = parseFdx(badFdx);
    expect(ast.warnings[0]?.code).toBe('FDX_XML_PARSE_ERROR');
    expect(ast.warnings[0]?.line).toBe(3);
    expect(ast.warnings[0]?.column).toBeGreaterThan(0);
  });

  it('auto-detects formats accurately and handles Markdown/Plaintext heuristics & default scene synthesis', () => {
    expect(detectScreenplayFormat(SAMPLE_FDX_FIXTURE, 'wrong.txt').format).toBe('fdx');

    const mdScript = `# Neon Demo\n\n**INT. COFFEE SHOP - DAY**\n\nMARA (smiling): Two espressos please.\nKAI: Make that three.\n`;
    expect(detectScreenplayFormat(mdScript).format).toBe('markdown');
    const mdAst = parseScreenplay(mdScript);
    expect(mdAst.scenes).toHaveLength(1);
    expect(mdAst.elements.filter((e) => e.type === 'dialogue')).toHaveLength(2);

    // E13 ALL-CAPS action guard + synthesized default scene in plain text
    const plainTreatment = `EXPLOSION SHATTERS THE GLASS!\nSmoke fills the room.\n\nMARA: We need to go now.`;
    const plainAst = parseScreenplay(plainTreatment, { format: 'plaintext' });
    expect(plainAst.warnings.some((w) => w.code === 'AMBIGUOUS_ALLCAPS_ACTION')).toBe(true);
    expect(plainAst.warnings.some((w) => w.code === 'SYNTHESIZED_DEFAULT_SCENE')).toBe(true);
    expect(plainAst.scenes).toHaveLength(1);
  });

  it('Items 10 & 11: parses **ARIA:** Markdown dialogue, prevents cross-scene ^ pairing in Fountain, and populates characterName on FDX Dialogue/Parenthetical', () => {
    // Item 10: Markdown bold/italic with colon inside or outside markers
    const mdBoldColon = `## Scene 1: INT. LAB - NIGHT\n\n**ARIA:** Hello.\n*THEO:* Ready?\n**ARIA**: Always.\n**THEO (whispering):** Let's go.\n`;
    expect(detectScreenplayFormat(mdBoldColon).format).toBe('markdown');
    const mdAst = parseScreenplay(mdBoldColon);
    const mdChars = mdAst.elements.filter((e) => e.type === 'character');
    const mdDialogues = mdAst.elements.filter((e) => e.type === 'dialogue');
    expect(mdChars.map((c) => c.characterName)).toEqual(['ARIA', 'THEO', 'ARIA', 'THEO']);
    expect(mdDialogues.map((d) => d.text)).toEqual(['Hello.', 'Ready?', 'Always.', "Let's go."]);

    // Item 11a: Fountain stray ^ after scene heading must NOT pair with Scene 1 dialogue
    const crossScene = `INT. LAB - NIGHT\n\nMARA\nFirst scene line.\n\nINT. HALLWAY - NIGHT\n\nKAI ^\nStray caret in second scene.\n`;
    const fountainAst = parseFountain(crossScene);
    const maraChar = fountainAst.elements.find((e) => e.type === 'character' && e.characterName === 'MARA');
    const kaiChar = fountainAst.elements.find((e) => e.type === 'character' && e.characterName === 'KAI');
    expect(maraChar?.dualDialogueGroupId).toBeUndefined();
    expect(kaiChar?.dualDialogueGroupId).toBeUndefined();

    // Item 11b: FDX Parenthetical & Dialogue populate characterName for AST parity
    const fdxWithParen = `<?xml version="1.0" encoding="UTF-8"?>
<FinalDraft Version="4">
  <Content>
    <Paragraph Type="Scene Heading"><Text>INT. LAB - NIGHT</Text></Paragraph>
    <Paragraph Type="Character"><Text>MARA (V.O.)</Text></Paragraph>
    <Paragraph Type="Parenthetical"><Text>(quietly)</Text></Paragraph>
    <Paragraph Type="Dialogue"><Text>Stay on the channel.</Text></Paragraph>
  </Content>
</FinalDraft>`;
    const fdxAst = parseFdx(fdxWithParen);
    const paren = fdxAst.elements.find((e) => e.type === 'parenthetical');
    const diag = fdxAst.elements.find((e) => e.type === 'dialogue');
    expect(paren?.characterName).toBe('MARA');
    expect(diag?.characterName).toBe('MARA');

    // Also verify DualDialogue in SAMPLE_FDX_FIXTURE populates characterName
    const sampleFdxAst = parseFdx(SAMPLE_FDX_FIXTURE);
    const dualDiags = sampleFdxAst.elements.filter((e) => e.type === 'dialogue' && e.isDualDialogue);
    expect(dualDiags.map((d) => d.characterName)).toEqual(['MARA', 'KAI']);
  });

  it('DEFECT-2 regression: parses standalone multi-line Markdown speaker cues without trailing colons and deduplicates in VisualBible', () => {
    const md = `## Scene 1: INT. LAB - NIGHT

**ARIA:**
(softly)
Did you bring the key?

**Aria (V.O.):**
Watch out.

*Aria:*
Stay behind the glass.

ARIA:
On my signal.

**ARIA:** We have to move now.

NOTE:
Remember to light the console from the left.

CUT TO:

FADE TO:
`;

    const ast = parseScreenplay(md, { format: 'markdown' });
    const charEls = ast.elements.filter((e) => e.type === 'character');
    const parenEls = ast.elements.filter((e) => e.type === 'parenthetical');
    const diagEls = ast.elements.filter((e) => e.type === 'dialogue');
    const transEls = ast.elements.filter((e) => e.type === 'transition');

    // All 5 ARIA cues strip trailing ":" and canonicalize to "ARIA"
    expect(charEls).toHaveLength(5);
    expect(charEls.every((c) => c.characterName === 'ARIA' && !c.text.includes(':'))).toBe(true);
    expect(charEls[1]?.characterExtensions).toEqual(['V.O.']);

    // Parenthetical and dialogues carry clean "ARIA" characterName
    expect(parenEls).toHaveLength(1);
    expect(parenEls[0]?.text).toBe('(softly)');
    expect(parenEls[0]?.characterName).toBe('ARIA');
    expect(diagEls.map((d) => d.text)).toEqual([
      'Did you bring the key?',
      'Watch out.',
      'Stay behind the glass.',
      'On my signal.',
      'We have to move now.',
    ]);
    expect(diagEls.every((d) => d.characterName === 'ARIA')).toBe(true);

    // Transitions remain transitions (never misclassified as characters)
    expect(transEls.map((t) => t.text)).toEqual(['CUT TO:', 'FADE TO:']);

    // Deduplicates cleanly into a single 'ARIA' character in buildVisualBible(ast)
    const bible = buildVisualBible(ast);
    expect(bible.characters.map((c) => c.name)).toEqual(['ARIA']);
  });

  it('M6-T4 regression [P2-1]: avoids phantom scenes on Markdown metadata bullets + ## Scene N followed by slugline, and excludes TITLE CARD/SUPER/CHYRON from cast', () => {
    const md = `# AURELIA CHRONOGRAPH

- **Client**: Aurelia Horology Geneva
- **Target Model**: seedance-2.0

## Scene 1: Precision Awakens

**INT. GENEVA ATELIER - DAWN**

Macro close-up on the watch.

VOICEOVER: Time is sculpted.

## Scene 2: End Card Reveal

**INT. STUDIO BLACK VOID - CONTINUOUS**

The watch floats into focus.

TITLE CARD: AURELIA — MASTER OF SECONDS
SUPER: GENEVA, 1898
CHYRON: SWISS MADE
`;
    const ast = parseScreenplay(md, { format: 'markdown' });
    expect(ast.titlePage.title).toBe('AURELIA CHRONOGRAPH');
    expect(ast.titlePage.custom['Client']).toBe('Aurelia Horology Geneva');
    expect(ast.scenes).toHaveLength(2);
    expect(ast.scenes[0]?.sceneNumber).toBe('1');
    expect(ast.scenes[0]?.slugline).toBe('INT. GENEVA ATELIER - DAWN');
    expect(ast.scenes[1]?.sceneNumber).toBe('2');
    expect(ast.scenes[1]?.slugline).toBe('INT. STUDIO BLACK VOID - CONTINUOUS');

    const bible = buildVisualBible(ast);
    const names = bible.characters.map((c) => c.name.toUpperCase());
    expect(names).toEqual(['VOICEOVER']);
    expect(names).not.toContain('TITLE CARD');
    expect(names).not.toContain('SUPER');
    expect(names).not.toContain('CHYRON');
  });

  it('M6-T5 regression [F-A10]: decodeXmlEntities preserves out-of-range/surrogate/zero numeric references without RangeError and parseFdx succeeds cleanly', () => {
    expect(decodeXmlEntities('Bad &#9999999; &#x110000; &#xD800; &#0; good &#65; &#x42;')).toBe(
      'Bad &#9999999; &#x110000; &#xD800; &#0; good A B'
    );

    const fdx = `<?xml version="1.0" encoding="UTF-8"?>
<FinalDraft DocumentType="Script" Template="No" Version="5">
  <Content>
    <Paragraph Type="Scene Heading"><Text>INT. ARCHIVE - NIGHT</Text></Paragraph>
    <Paragraph Type="Action"><Text>A glyph reads &#9999999; and &#x110000; on the wall.</Text></Paragraph>
  </Content>
</FinalDraft>`;
    const ast = parseFdx(fdx);
    expect(ast.warnings.filter((w) => w.severity === 'error')).toHaveLength(0);
    expect(ast.scenes).toHaveLength(1);
    const actionEl = ast.scenes[0]?.elements.find((e) => e.type === 'action');
    expect(actionEl?.text).toContain('&#9999999;');
  });
});




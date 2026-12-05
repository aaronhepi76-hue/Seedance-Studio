export const SAMPLE_FOUNTAIN_SCREENPLAY = `Title: NEON RAIN
Credit: Written by
Author: Seedance Director Studio
Draft date: 2026-12-03

INT. RAIN-SLICKED NOODLE SHOP - NIGHT

Steam rises from ceramic bowls under flickering cyan neon tubes. Rain streaks down the fogged glass storefront.

MAYA (30s, sharp amber-tinted coat, damp dark bob) sits on the left side of the counter, holding a brass pocket watch.

KENJI (30s, charcoal rain jacket, wire-rim glasses) slides onto the stool on the right, catching his breath.

MAYA
(quietly, eyeing the window)
You're four minutes late, Kenji.

KENJI
The Maglev shut down at Sector Nine. Did you bring the reel?

Maya sets a weathered silver film canister between them. <A distant siren wails outside as rain patters on the awning.>

MAYA
Twenty-four frames per second. Every frame accounted for.

EXT. NEON ALLEYWAY - CONTINUOUS

Neon puddles reflect the alley walls. Maya and Kenji step out into the downpour, collars turned up.

(A brooding analog synth bassline swells softly beneath the rain.)

KENJI
If we miss the midnight courier, the whole cut disappears.

MAYA
Then don't blink.
`;

export const SAMPLE_CUSTOM_WORKFLOW_YAML = `apiVersion: seedance-studio/v1
kind: WorkflowPlugin
metadata:
  id: custom-trailer-qc-pack
  name: Custom Trailer Continuity & Spotting QC
  version: 1.0.0
  author: Studio User
  description: Generates shots, validates continuity, and exports a REAPER DAW session for trailer mix review.
  tags:
    - custom
    - trailer
    - qc
  compatibleModels:
    - seedance-2.5
    - seedance-2.0
permissions:
  - project:read
  - project:write
  - daw:export
inputs:
  type: object
  properties:
    targetModel:
      type: string
      default: seedance-2.5
steps:
  - id: inspect_project
    name: Inspect Project State
    type: builtin_tool
    tool: get_project_state
    with: {}
  - id: compile_first_shot
    name: Compile Lead Shot Prompt
    type: builtin_tool
    dependsOn:
      - inspect_project
    tool: compile_seedance_prompt
    with: {}
  - id: export_daw_rpp
    name: Export REAPER Session
    type: daw_export
    dependsOn:
      - compile_first_shot
    format: rpp
`;

import content from "./tutorial-content.json" with { type: "json" };

export const REPOSITORY_URL = content.repositoryUrl;

export interface TutorialItem {
  readonly title?: string;
  readonly body?: string;
  readonly command?: string;
  readonly say?: string;
  readonly tag?: string;
}
export interface TutorialSection {
  readonly id: string;
  readonly title: string;
  readonly intro?: string;
  readonly numbered?: boolean;
  readonly items: readonly TutorialItem[];
}
export interface TutorialCopy {
  readonly title: string;
  readonly lead: string;
  readonly openHere: string;
  readonly openBeside: string;
  readonly openHint: string;
  readonly backToTutorial: string;
  readonly opening: string;
  readonly retry: string;
  readonly askDefault: string;
  readonly askYes: string;
  readonly askNo: string;
  readonly copy: string;
  readonly copied: string;
  readonly sayLabel: string;
  readonly commandLabel: string;
  readonly contents: string;
  readonly next: string;
  readonly tabs: readonly string[];
  readonly sections: readonly TutorialSection[];
}
export const TUTORIAL_LAYOUT = content.layout as unknown as readonly (readonly (readonly [string, number])[])[];
const zh: TutorialCopy = { ...content.tutorialCopy.zh, retry: "重试" };
const en: TutorialCopy = { ...content.tutorialCopy.en, retry: "Retry" };
export const tutorialCopy: Readonly<Record<"zh" | "en", TutorialCopy>> = { zh, en };

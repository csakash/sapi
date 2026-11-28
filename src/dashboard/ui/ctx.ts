/**
 * Callbacks the views use to reach the app shell (app.ts fills these in at boot), so view
 * modules don't import app.ts and stay importable by tests.
 */
import type { RequestRow } from "../types.ts";
import type { Kid } from "./dom.ts";
import type { Tab } from "./state.ts";

export const ctx = {
  /** Rebuild the current view from scratch (and re-fetch its data). */
  render: (): void => {},
  /** Switch tabs. */
  go: (_tab: Tab): void => {},
  openDrawer: (_row: RequestRow): void => {},
  /** Show a modal with this content and accessible name; focus `focus` if given. */
  openModal: (_label: string, _kids: Kid[], _focus?: HTMLElement): void => {},
  closeAll: (): void => {},
  /** Server info or the alert count changed: redraw the header. */
  headerChanged: (): void => {},
  /** The Live toggle changed. */
  liveChanged: (): void => {},
};

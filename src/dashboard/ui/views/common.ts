/** Loading helpers shared by the views. */
import type { ClientsResponse } from "../../types.ts";
import { ApiFailure, api, query } from "../api.ts";
import { messageOf } from "../components.ts";
import { h, put } from "../dom.ts";
import { rememberClients, setServer, state } from "../state.ts";

export const tz = (): number => new Date().getTimezoneOffset();

/** Each call returns a check that is true only while no newer call has started. */
export function latest(): () => () => boolean {
  let n = 0;
  return () => {
    const mine = ++n;
    return () => mine === n;
  };
}

/** Fill the client directory (names and colours for request rows and the client picker). */
export async function loadDirectory(): Promise<void> {
  const res = await api<ClientsResponse>("GET", `/api/clients${query({ range: state.range, tz: tz() })}`);
  setServer(res.server);
  rememberClients(res.clients);
}

/** Show a load failure in a card, unless the session is gone (the sign-in screen takes over). */
export function loadFailed(id: string, e: unknown): void {
  if (e instanceof ApiFailure && e.status === 401) return;
  const el = document.getElementById(id);
  if (el) put(el, h("div", { class: "empty errtext" }, messageOf(e)));
}

/** Update a card in place, if it's on screen. */
export function fill(id: string, build: (el: HTMLElement) => void): void {
  const el = document.getElementById(id);
  if (el) build(el);
}

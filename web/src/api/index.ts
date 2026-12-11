import { httpApi } from "./http";
import { mockApi } from "./mock";
import type { Api } from "./types";

export * from "./types";

/** `vite --mode mock` のときだけモックを使う。ほかでは HTTP（/api/v1）。 */
export const api: Api = import.meta.env.MODE === "mock" ? mockApi : httpApi;
export const isMock = import.meta.env.MODE === "mock";

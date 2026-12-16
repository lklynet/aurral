import { indexMusic } from "../outside/music.ts";
import { loadCatalogue } from "./catalogue.ts";

export const catalogue = loadCatalogue();
export const music = indexMusic(catalogue);

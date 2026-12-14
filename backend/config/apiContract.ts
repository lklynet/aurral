import { API_CONTRACT as contract } from "../../lib/apiContract.ts";

export const audioAnalysisEnabled = process.env.AURRAL_AUDIO_ANALYSIS !== "0";

export const API_CONTRACT = audioAnalysisEnabled
  ? contract
  : { ...contract, features: contract.features.filter((feature) => feature !== "smartShuffle") };

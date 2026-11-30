import { AsyncLocalStorage } from "node:async_hooks";

const inRequest = new AsyncLocalStorage<boolean>();

export const isServingRequest = () => inRequest.getStore() === true;

export const runInRequestContext = <T>(run: () => T) => inRequest.run(true, run);

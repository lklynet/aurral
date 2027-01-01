// The recorded catalogue predates original names, so the lab gives one artist
// the names its Japanese listeners know it by. Every other entry has one name.
const ORIGINAL_NAMES = new Map([
  ["8c529495-91f5-4e2f-b71b-adcb66878d04", "ジャパニーズ・ブレックファスト"],
  ["f4e55ff9-2fe6-417c-a631-f4cf528edc61", "ジュビリー"],
  ["0abc4e9a-af0b-4e6b-b21c-df91889b870d", "パプリカ"],
  ["e94e4013-4236-4106-be51-1f37437936b6", "ビー・スウィート"],
]);

export const originalName = (id: string | null | undefined) => ORIGINAL_NAMES.get(id ?? "");

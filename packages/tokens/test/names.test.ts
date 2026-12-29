import { expect, test } from "bun:test";
import { agentMonogram, initialsOf } from "../src/names";

test("agent monogram matches the web's Swiss rules", () => {
  expect(agentMonogram("经营分析师")).toBe("经");
  expect(agentMonogram("老板助理")).toBe("老");
  expect(agentMonogram("执行助手")).toBe("执");
  expect(agentMonogram("执行助手2号")).toBe("执2");
  expect(agentMonogram("老K")).toBe("K");
  expect(agentMonogram("豆包管家")).toBe("豆");
  expect(agentMonogram("Waybi管家")).toBe("W");
  expect(agentMonogram("waybi")).toBe("W");
  expect(agentMonogram("🌴 Ana Souza")).toBe("AS");
  expect(agentMonogram("")).toBe(initialsOf(""));
  expect(agentMonogram("执行助手2号", undefined, true)).toBe("执");
  expect(agentMonogram("Ana Souza", undefined, true)).toBe("A");
});

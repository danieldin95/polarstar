// Called before creating any browser, server, key, temporary file or child process.
import {basename} from "node:path";
import {writeFileSync} from "node:fs";

export function describe({title, requires, inputs, steps, expected, cases = {}}) {
    const args = process.argv.slice(2);
    if (!args.includes("--describe")) return;

    const selected = args.filter(arg => arg !== "--describe");
    const keys = Object.keys(cases);
    if (selected.some(arg => !keys.includes(arg))) {
        console.error("可选场景  " + keys.join(" "));
        process.exit(2);
    }
    const lines = [
        `【${basename(process.argv[1])}】${title}`,
        "预置条件  " + requires,
        "输入参数  " + inputs,
    ];
    if (!selected.length) {
        lines.push("测试步骤与状态检查", ...steps.map((step, i) => `  ${i + 1}. ${step}`),
            "预期结果  " + expected);
    }
    for (const key of selected.length ? selected : keys) {
        const [input, check, result] = cases[key];
        lines.push("", `【${key}】`, "测试步骤与状态检查",
            "  1. " + input, "  2. " + check, "预期结果  " + result);
    }
    // Flush the full plan even when stdout is piped.
    writeFileSync(1, lines.join("\n") + "\n");
    process.exit(0);
}

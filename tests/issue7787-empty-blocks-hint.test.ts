import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCALES, MESSAGES } from "../src/web/i18n.ts";

// #7787: after an authored client checkpoint lands, the ACP state is rebased
// onto it and the panel legitimately shows "0 compression blocks" (the old
// blocks were superseded; their originals stay in CCR). That number alone
// reads as data loss, so the empty state must say so in every locale.

test("#7787: every locale's empty-blocks hint explains the checkpoint rebase", () => {
    for (const locale of LOCALES) {
        const msg = (MESSAGES as Record<string, Record<string, string>>)[locale]!["det.blocks_empty"];
        assert.ok(typeof msg === "string" && msg.length > 0, `${locale}: det.blocks_empty missing`);
        assert.match(msg, /checkpoint|체크포인트/i, `${locale}: must name the checkpoint rebase`);
        assert.match(msg, /CCR/, `${locale}: must point at CCR for recovery`);
    }
});

test("#7787: the hint still opens with the plain empty-state sentence", () => {
    const zh = (MESSAGES as Record<string, Record<string, string>>)["zh-CN"]!["det.blocks_empty"]!;
    assert.ok(zh.startsWith("尚无压缩块"), zh);
    const en = (MESSAGES as Record<string, Record<string, string>>)["en"]!["det.blocks_empty"]!;
    assert.ok(en.startsWith("No compression blocks yet"), en);
});

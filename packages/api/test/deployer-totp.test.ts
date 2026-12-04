import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import { MonitorAuth } from "../src/apiServer/monitor/MonitorAuth";
import { DeployerTotp } from "../src/apiServer/review/DeployerTotp";
import { totpCode } from "./softAuthenticator";

test("deployer 2FA: a code works once, also across processes (hub, review page, bmfk approve)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deployer-totp-"));
    const { secret } = MonitorAuth.generateTotpSecret("ann");
    const deployer = new DeployerTotp(dir), approve = new DeployerTotp(dir);
    deployer.save("ann", secret);

    assert.equal(deployer.verify("ann", secret, totpCode(secret)), null);
    assert.equal(approve.verify("ann", secret, totpCode(secret)), "TOTP code already used");

    // Another process has its own memory: only the record on disk stops it.
    const step = Math.floor(Date.now() / 1000 / 30);
    assert.equal((approve as any).claim("ann", step), false);
    assert.equal((approve as any).claim("ann", step - 1), false);
    assert.equal((approve as any).claim("bob", step), true);
    assert.equal((approve as any).claim("ann", step + 1), true);
    const used = fs.readdirSync(path.join(dir, "2fa-used"));
    assert.equal(used.length, 2, "one record per login: the older steps are removed");
    assert.equal(fs.statSync(path.join(dir, "2fa-used", used[0])).mode & 0o777, 0o600);
});

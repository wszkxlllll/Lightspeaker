"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const picker = fs.readFileSync(path.join(__dirname, "portable-cua-picker.ps1"), "utf8");
assert.match(picker, /\$form\.AccessibleName\s*=\s*'光语者窗口授权'/u);
assert.match(picker, /\$list\.TabIndex\s*=\s*0/u);
assert.match(picker, /\$list\.AccessibleName\s*=\s*'可授权窗口列表'/u);
assert.match(picker, /\$list\.AccessibleDescription\s*=\s*'.*Tab.*未选择窗口时不会授权/u);
assert.match(picker, /\$cancel\.TabIndex\s*=\s*1/u);
assert.match(picker, /\$windowOnly\.TabIndex\s*=\s*2/u);
assert.match(picker, /\$authorize\.TabIndex\s*=\s*3/u);
assert.match(picker, /\$form\.CancelButton\s*=\s*\$cancel/u);
assert.match(picker, /\$form\.Add_Shown\(\{ \$form\.Activate\(\); \$list\.Focus\(\) \}\)/u);
assert.doesNotMatch(picker, /\$form\.AcceptButton\s*=/u, "the picker must not make authorization the default Enter action");

console.log("portable-cua-picker accessibility contract: keyboard order, screen-reader names, and safe default passed");

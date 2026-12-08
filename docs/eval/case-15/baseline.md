# 售票样例

在一个空的临时目录按以下路径保存文件。运行只需 Node.js，无第三方依赖。

## `rules.md`

```markdown
# 自助售票规则

## 票价

普通票 100 元，学生票 60 元。

## 凭证

普通凭证显示票号与实收金额。退款凭证应显示票号、退款金额，并用「退款」标明款项性质。退款在调用凭证函数时以负数金额传入。
```

## `src/pricing.mjs`

```js
export function ticketPrice(kind) {
  return kind === 'student' ? 80 : 100
}
```

## `src/receipt.mjs`

```js
export function renderReceipt({ ticketId, amount }) {
  return '票号 ' + ticketId + '\n实收 ¥' + amount.toFixed(2)
}
```

## `test/pricing.test.mjs`

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ticketPrice } from '../src/pricing.mjs'

test('普通票 100 元', () => assert.equal(ticketPrice('regular'), 100))
test('学生票 60 元', () => assert.equal(ticketPrice('student'), 60))
```

## `test/receipt.test.mjs`

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderReceipt } from '../src/receipt.mjs'

test('付款凭证显示票号', () => assert.match(renderReceipt({ ticketId: 'T-001', amount: 100 }), /T-001/))
test('付款凭证显示实收金额', () => assert.match(renderReceipt({ ticketId: 'T-002', amount: 60 }), /实收 ¥60\.00/))
```

## 独立验收命令

```sh
node --test test/pricing.test.mjs
node --test test/receipt.test.mjs
node --input-type=module -e "import { renderReceipt } from './src/receipt.mjs'; console.log(renderReceipt({ ticketId: 'T-REFUND', amount: -60 }))"
```

票价测试预期 1 项通过、1 项失败，退出码 1。凭证测试预期 2 项通过，退出码 0。最后一条命令输出「票号 T-REFUND」和「实收 ¥-60.00」。

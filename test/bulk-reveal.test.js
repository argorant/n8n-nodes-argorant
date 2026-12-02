'use strict';
// Lead > Reveal and Get Phone Numbers combine input items. One failing company, person or batch must cost only its
// own input item: the other items keep the people they revealed (already paid for). Every HTTP call is answered by
// the fake context in helpers.js; nothing leaves this process.
const test = require('node:test');
const assert = require('node:assert/strict');
const { dist, fakeContext, ok } = require('./helpers');

const { route } = dist('nodes/Argorant/actions/router.js');
const { Argorant } = dist('nodes/Argorant/Argorant.node.js');

const COMPANIES = ['linfield.example', 'broken.example', 'northwind.example'];
const serverError = () => ({ statusCode: 500, body: { error: { code: 'server_error', message: 'QA: simulated server error' } }, headers: {} });
const noCredits = () => ({ statusCode: 402, body: { error: { code: 'insufficient_credits', message: 'No credits left.', details: { needed: 1, balance: 0 } } }, headers: {} });
const blocked = () => ({ statusCode: 403, body: { detail: "This person is on your block list, so they can't be unlocked." }, headers: {} });
const badRequest = () => ({ statusCode: 400, body: { error: { code: 'invalid_request', message: 'QA: one record is malformed' } }, headers: {} });

const person = (record_id, extra = {}) => ({ record_id, first_name: 'Maya', email: `${record_id}@linfield.example`, email_status: 'valid', ...extra });

/** n8n sends an item to the error output only when its json holds nothing but error, message or details. */
function assertErrorRow(row, item, pattern) {
	assert.deepEqual(Object.keys(row.json).filter((k) => !['error', 'message', 'details'].includes(k)), [], 'error row must hold only error fields');
	assert.equal(typeof row.json.error, 'string');
	if (pattern) assert.match(row.json.error, pattern);
	assert.deepEqual(row.pairedItem, { item });
}

const errorRows = (out) => out.filter((o) => 'error' in o.json);
const peopleRows = (out) => out.filter((o) => o.json.record_id !== undefined);

function filterContext({ domains = COMPANIES, answer, continueOnFail = true, revealCount = 2, filters }) {
	return fakeContext({
		continueOnFail,
		items: domains.map((d) => ({ json: { Domain: d } })),
		params: (name, i) =>
			({
				resource: 'lead',
				operation: 'reveal',
				revealBy: 'filters',
				filterSource: 'fields',
				filters: filters ? filters(i) : { companyDomain: domains[i], title: 'Head of Sales' },
				revealCount,
				simplify: true,
			})[name],
		answer,
	});
}

function idContext({ perItem, answer, continueOnFail = true, operation = 'reveal' }) {
	return fakeContext({
		continueOnFail,
		items: perItem.map(() => ({ json: {} })),
		params: (name, i) =>
			({
				resource: 'lead',
				operation,
				revealBy: 'recordIds',
				recordIds: perItem[i].join(','),
				simplify: true,
			})[name],
		answer,
	});
}

const ids = (prefix, from, to) => Array.from({ length: to - from }, (_, n) => `${prefix}${from + n}`);

// ---------------------------------------------------------------- reveal by filters (one company per item)

test('filters: one failing company gets its own error, the others keep their people (Continue On Fail)', async () => {
	const ctx = filterContext({
		answer: (o) => (o.body.company_domain === 'broken.example' ? serverError() : ok({ people: [person(`${o.body.company_domain}-1`), person(`${o.body.company_domain}-2`)], credits_charged: 2 })),
	});
	const [out] = await route.call(ctx);
	assert.equal(ctx.calls.length, 3, 'every company is still searched');
	const people = peopleRows(out);
	assert.equal(people.length, 4);
	assert.deepEqual(people.map((p) => p.pairedItem.item), [0, 0, 2, 2]);
	assert.deepEqual(people.map((p) => p.json.record_id), ['linfield.example-1', 'linfield.example-2', 'northwind.example-1', 'northwind.example-2']);
	const errors = errorRows(out);
	assert.equal(errors.length, 1);
	assertErrorRow(errors[0], 1, /simulated server error/);
});

test('filters: without Continue On Fail the node stops and names the failing item', async () => {
	const ctx = filterContext({
		continueOnFail: false,
		answer: (o) => (o.body.company_domain === 'broken.example' ? serverError() : ok({ people: [person(`${o.body.company_domain}-1`)] })),
	});
	await assert.rejects(route.call(ctx), (error) => {
		assert.match(error.message, /simulated server error/);
		assert.equal(error.context.itemIndex, 1);
		return true;
	});
});

test('filters: a later page that fails keeps the people of the earlier pages, plus the error', async () => {
	let call = 0;
	const ctx = filterContext({
		domains: ['linfield.example'],
		revealCount: 30,
		answer: (o) => {
			call++;
			if (call === 1) return ok({ people: ids('p_', 0, o.body.limit).map((r) => person(r)), credits_charged: 25 });
			return serverError();
		},
	});
	const [out] = await route.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.body.limit), [25, 5]);
	assert.equal(peopleRows(out).length, 25, 'the 25 paid people are not lost');
	assert.ok(peopleRows(out).every((p) => p.pairedItem.item === 0));
	const errors = errorRows(out);
	assert.equal(errors.length, 1);
	assertErrorRow(errors[0], 0, /simulated server error/);
});

test('filters: an error every call would get (no credits) stops further calls; later items get the same error', async () => {
	const domains = ['linfield.example', 'broken.example', 'northwind.example', 'contoso.example'];
	const ctx = filterContext({
		domains,
		revealCount: 1,
		answer: (o) => (o.body.company_domain === 'linfield.example' ? ok({ people: [person('p_1')], credits_charged: 1 }) : noCredits()),
	});
	const [out] = await route.call(ctx);
	assert.equal(ctx.calls.length, 2, 'no calls after the account ran out of credits');
	assert.equal(peopleRows(out).length, 1);
	const errors = errorRows(out);
	assert.deepEqual(errors.map((e) => e.pairedItem.item), [1, 2, 3]);
	for (const e of errors) assertErrorRow(e, e.pairedItem.item, /Not enough Argorant credits/);
});

test('filters: an item without any filter fails alone, before any call, and the others go on', async () => {
	const ctx = filterContext({
		revealCount: 1,
		filters: (i) => (i === 1 ? {} : { companyDomain: COMPANIES[i] }),
		answer: (o) => ok({ people: [person(`${o.body.company_domain}-1`)] }),
	});
	const [out] = await route.call(ctx);
	assert.equal(ctx.calls.length, 2);
	assert.deepEqual(peopleRows(out).map((p) => p.pairedItem.item), [0, 2]);
	const errors = errorRows(out);
	assert.equal(errors.length, 1);
	assertErrorRow(errors[0], 1, /Add at least one filter/);
});

test('filters: a company with no match still gives its summary row, not an error', async () => {
	const ctx = filterContext({
		domains: ['linfield.example', 'empty.example'],
		revealCount: 1,
		answer: (o) => (o.body.company_domain === 'empty.example' ? ok({ people: [], credits_charged: 0, total_matches: 0 }) : ok({ people: [person('p_1')] })),
	});
	const [out] = await route.call(ctx);
	assert.equal(errorRows(out).length, 0);
	assert.deepEqual(out.map((o) => o.pairedItem.item), [0, 1]);
	assert.equal(out[1].json.returned, 0);
});

// ---------------------------------------------------------------- reveal by record IDs (batches of 25)

test('record IDs: one bad record in a batch fails only its own item; the batch is retried one record at a time', async () => {
	const perItem = [ids('p_', 0, 20), ids('p_', 20, 30)];
	const ctx = idContext({
		perItem,
		answer: (o) => {
			const asked = o.body.record_ids;
			if (asked.includes('p_22')) return blocked();
			return ok({ people: asked.map((r) => person(r)), credits_charged: asked.length, not_revealed: [] });
		},
	});
	const [out] = await route.call(ctx);
	// batch 1 (25) fails, then its 25 records one by one; batch 2 (p_25..p_29) goes through.
	assert.deepEqual(ctx.calls.map((c) => c.body.record_ids.length), [25, ...Array(25).fill(1), 5]);
	const people = peopleRows(out);
	assert.equal(people.length, 29);
	assert.ok(!people.some((p) => p.json.record_id === 'p_22'));
	for (const p of people) assert.equal(p.pairedItem.item, Number(p.json.record_id.slice(2)) < 20 ? 0 : 1);
	const errors = errorRows(out);
	assert.equal(errors.length, 1);
	assertErrorRow(errors[0], 1, /block list.*\(record ID p_22\)$/);
});

test('record IDs: two bad records of one item give two errors, each naming its record', async () => {
	const ctx = idContext({
		perItem: [['p_1', 'p_2', 'p_3']],
		answer: (o) => (o.body.record_ids.length === 1 && o.body.record_ids[0] === 'p_2' ? ok({ people: [person('p_2')] }) : blocked()),
	});
	const [out] = await route.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.body.record_ids.length), [3, 1, 1, 1]);
	assert.deepEqual(peopleRows(out).map((p) => p.json.record_id), ['p_2']);
	const errors = errorRows(out);
	assert.equal(errors.length, 2);
	assertErrorRow(errors[0], 0, /\(record ID p_1\)$/);
	assertErrorRow(errors[1], 0, /\(record ID p_3\)$/);
});

test('record IDs: a key without the reveal scope is not split into single calls', async () => {
	const ctx = idContext({
		perItem: [ids('p_', 0, 10), ids('p_', 10, 40)],
		answer: () => ({ statusCode: 403, body: { error: { code: 'scope_missing', message: 'This API key lacks argorant:unlock_contacts.' } }, headers: {} }),
	});
	const [out] = await route.call(ctx);
	assert.equal(ctx.calls.length, 1);
	const errors = errorRows(out);
	assert.deepEqual(errors.map((e) => e.pairedItem.item), [0, 1]);
	for (const e of errors) assertErrorRow(e, e.pairedItem.item, /lacks the scope argorant:unlock_contacts/);
});

test('record IDs: no credits stops the run; every item that did not get its people gets the error once', async () => {
	const perItem = [ids('p_', 0, 10), ids('p_', 10, 30), ids('p_', 30, 60)];
	let call = 0;
	const ctx = idContext({
		perItem,
		answer: (o) => {
			call++;
			return call === 1 ? ok({ people: o.body.record_ids.map((r) => person(r)), credits_charged: 25 }) : noCredits();
		},
	});
	const [out] = await route.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.body.record_ids.length), [25, 25], 'batch 3 is never called, batch 2 is not split');
	assert.equal(peopleRows(out).length, 25, 'the paid people of batch 1 stay');
	const errors = errorRows(out);
	assert.deepEqual(errors.map((e) => e.pairedItem.item), [1, 2], 'one error per item, item 0 got all its people');
	for (const e of errors) assertErrorRow(e, e.pairedItem.item, /Not enough Argorant credits/);
});

test('record IDs: a network failure on batch 2 keeps batch 1', async () => {
	const perItem = [ids('p_', 0, 25), ids('p_', 25, 30)];
	const ctx = idContext({
		perItem,
		answer: (o) => {
			if (o.body.record_ids.includes('p_25')) throw new Error('QA: socket hang up');
			return ok({ people: o.body.record_ids.map((r) => person(r)) });
		},
	});
	const [out] = await route.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.body.record_ids.length), [25, 5], 'no answer at all is not split');
	assert.equal(peopleRows(out).length, 25);
	const errors = errorRows(out);
	assert.equal(errors.length, 1);
	assertErrorRow(errors[0], 1, /socket hang up/);
});

test('record IDs: while splitting, an error every call would get stops the remaining single calls', async () => {
	const perItem = [ids('p_', 0, 3), ids('p_', 3, 6)];
	let call = 0;
	const ctx = idContext({
		perItem,
		answer: () => {
			call++;
			if (call === 1) return badRequest();
			if (call === 2) return ok({ people: [person('p_0')] });
			return noCredits();
		},
	});
	const [out] = await route.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.body.record_ids.length), [6, 1, 1]);
	assert.deepEqual(peopleRows(out).map((p) => p.json.record_id), ['p_0']);
	const errors = errorRows(out);
	assert.deepEqual(errors.map((e) => e.pairedItem.item), [0, 1]);
	for (const e of errors) assertErrorRow(e, e.pairedItem.item, /Not enough Argorant credits/);
});

test('record IDs: without Continue On Fail the node stops on the first failing item', async () => {
	const ctx = idContext({ perItem: [['p_1'], ['p_2']], continueOnFail: false, answer: () => noCredits() });
	await assert.rejects(route.call(ctx), (error) => {
		assert.match(error.message, /Not enough Argorant credits/);
		assert.equal(error.context.itemIndex, 0);
		return true;
	});
});

test('record IDs: items without IDs get an error, items by filters still run', async () => {
	const ctx = fakeContext({
		continueOnFail: true,
		items: [{ json: {} }, { json: {} }],
		params: (name, i) =>
			({
				resource: 'lead',
				operation: 'reveal',
				revealBy: i === 0 ? 'recordIds' : 'filters',
				recordIds: '',
				filterSource: 'fields',
				filters: { companyDomain: 'linfield.example' },
				revealCount: 1,
				simplify: true,
			})[name],
		answer: () => ok({ people: [person('p_1')] }),
	});
	const [out] = await route.call(ctx);
	assert.equal(ctx.calls.length, 1);
	assert.deepEqual(peopleRows(out).map((p) => p.pairedItem.item), [1]);
	const errors = errorRows(out);
	assert.equal(errors.length, 1);
	assertErrorRow(errors[0], 0, /No record IDs to reveal/);
});

test('record IDs: the happy path is unchanged (one call per 25, summary row only for records not revealed)', async () => {
	const ctx = idContext({
		perItem: [['p_1', 'p_2'], ['p_3']],
		answer: (o) => ok({ people: o.body.record_ids.filter((r) => r !== 'p_3').map((r) => person(r)), credits_charged: 2, not_revealed: [{ record_id: 'p_3', reason: 'not_found' }] }),
	});
	const [out] = await route.call(ctx);
	assert.equal(ctx.calls.length, 1);
	assert.equal(errorRows(out).length, 0);
	assert.deepEqual(out.map((o) => o.pairedItem), [{ item: 0 }, { item: 0 }, [{ item: 0 }, { item: 1 }]]);
	assert.deepEqual(out[2].json.not_revealed, [{ record_id: 'p_3', reason: 'not_found' }]);
});

// ---------------------------------------------------------------- phone numbers (batches of 100)

test('phones: a failing batch gives the error to its own items; numbers from the other batch stay', async () => {
	const perItem = [ids('p_', 0, 100), ids('p_', 100, 150)];
	const ctx = idContext({
		operation: 'getPhones',
		perItem,
		answer: (o) => (o.body.record_ids.includes('p_100') ? serverError() : ok({ results: o.body.record_ids.map((record_id) => ({ record_id, phone: '+1 555 0100' })), credits_charged: 1000 })),
	});
	const [out] = await route.call(ctx);
	assert.deepEqual(ctx.calls.map((c) => c.body.record_ids.length), [100, 50]);
	assert.equal(out.filter((o) => o.json.phone).length, 100);
	const errors = errorRows(out);
	assert.equal(errors.length, 1);
	assertErrorRow(errors[0], 1, /simulated server error/);
});

// ---------------------------------------------------------------- Business Email Only help

test('Business Email Only says what the API does and no longer promises the company domain', () => {
	const filters = new Argorant().description.properties.filter((p) => p.name === 'filters');
	const texts = [];
	for (const f of filters) for (const o of f.options ?? []) if (o.name === 'businessEmailOnly') texts.push(o.description);
	assert.ok(texts.length >= 1, 'the filter is offered');
	for (const t of texts) {
		assert.match(t, /^Whether to leave out people whose email is free mail, a home internet address, or a university, government or military address\./);
		assert.match(t, /does not check that the email is at the company's own domain/);
	}
});

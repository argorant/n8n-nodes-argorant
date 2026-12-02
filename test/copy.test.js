'use strict';
// Copy rules for every text a user or an AI agent reads in the nodes: no long dashes, no other vendor names,
// example addresses on reserved domains only, and every operation that spends credits or sends email says so.
const test = require('node:test');
const assert = require('node:assert/strict');
const { dist } = require('./helpers');

const { Argorant } = dist('nodes/Argorant/Argorant.node.js');
const { ArgorantTrigger } = dist('nodes/ArgorantTrigger/ArgorantTrigger.node.js');
const { ArgorantApi } = dist('credentials/ArgorantApi.credentials.js');

function strings(value, out = []) {
	if (typeof value === 'string') out.push(value);
	else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
	else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));
	return out;
}

const all = [
	...strings(new Argorant().description),
	...strings(new ArgorantTrigger().description),
	...strings(new ArgorantApi().properties),
];

// Other vendor and tool names, kept only as SHA-256 hashes of the lowercase name so the names never ship in
// this repo's text or the npm tarball. The test hashes every word (and every dotted word pair) of each string.
const { createHash } = require('node:crypto');
const VENDOR_HASHES = new Set([
	'8d3aa1a6f227d714692a9d5a7fbbda496fb09f17f7207a11ffd0a4cca6cf35b7',
	'ca4920e00543273f1b6189ff12d4759db939f28af80d935fb0be4924e4d1f008',
	'e9a63a4eb15738ae85cd416221c8fcc4ccc0018fac91335b42eaa016c76e87f9',
	'1ed9c4669b0b7f12fe14ed7fa498906515a275a00c8570c14fb29d2bd62271a6',
	'bb910d99bb96ee4c0e7e7a89046979ff0935a528dcc517bc2cb2f33eb59633e7',
	'2964c445c68d860bbebd77f27a267b3092c31900c511a5065cbf06b2d43210bc',
	'5a3cd73b85330e5fb4a0e74e8f8c0e9a65a44422f65aa5d4daca31df45f110b4',
	'91baef02ea6919d001371c7d8aa579e298f58016d99f27c275b809134f9cd7d4',
	'8495ce222a028b5564990bb9a6bd1f59975290c8f15ee60747f4545c89bb5ad9',
	'c9544986a471ca3c96923d34be207c2b30265915cfd6fc5dbec1f234f4283cea',
	'06363555054de198a87c4c743572dd5113a5fa5d298b9478a30c29ebb9d38b97',
	'cbcf6dfcd8154efc7f557a8728f33230790ffb052623db045f4530fa94a48f47',
	'41fa7f1079d885a83c5fb40a3ac3890ae74d96318ee03830fc2b0d493f9200d0',
	'fc2fa57686de0f0111d38a9d311fe3a06361d0aa209d12a0ea4b81f212e31655',
	'0d56d1e21405cc892a91c88ab41fa50a741dabbef5f3a5f444cc474fcbdfd961',
	'e5d7919b9d7a99c9f6bea0b26f25de84231efccef45b7d63e12859be0d992c69',
	'f1a685df3407f1f2ac1eb92eed9d947c83ae94bdce273a825fafe2a17c86d2b4',
	'5a2bb24dc707f2a69361994eed72ae17d218224abc13d487b9e89c3cd5873640',
	'67d6bb4f0e462da772a8a4b2cfcb57bf85ddf1f75eda66dcc9ea83b8218a47fd',
	'9344fd3b18e1fcbc8b4643a1ce4f213c53765dbf96c79240b06dbce1312e0cd7',
	'fc5f45028e93eecbcf9675b5cef086e955bc34dcdc8540f2b806236fe08e8cf4',
	'5e8bf108492dfd58e25eeae3b212d61c34d9fd4e8061e5dcda4ac6a01112b624',
	'2db66b5a13e8f96512bf41047a1a1540830da1b081cf13e351a6a2cf1f2ba790',
	'0acd3d5be39ac1139ebb8d12c982f07190a8300bf7150a5f3534aa4b900c2d1a',
	'8a92f9b5c275fe8f1547db887a241b6e3fb4937ba7d412ab98e2f4b855a70371',
	'fed4caac2ea27a0857c5dac29cd65910da507aa809c3d1a4bc43992334b9e91d',
	'91b6da07adf530f8a9710301b4fd94c3828058e4942a68e48627dc28c6688778',
	'3ccbd9105a45d8fcd4a0101c6532c599f6f59cfa4d4ce378792f547a869a4bea',
	'd7ccdd668ce4b5192dc67bac630ab21572f0ece11b8986e65e0bfe7eff0ec086',
	'7d3194f79e645c42e4396dda38be04766810ec6a00d00aced3ffc2a0a1f1a9ef',
	'60965168ce762e949600281ba6d01fee136e5b6e8257b1f216f9025ed324474c',
	'c70eca6b0f88f44d81a41311647e50fda1ac454ec04ffd442b0eb4743a993131',
	'c857d09db23e6822e3600bc06ad8d58f92ed62bc8efd81c753f77048662cb97d',
	'5d72436256ada53828b51895a94bb8489e9f1ac4fe937a8024ef1594e7045ff6',
	'84308bea454057aa509a12fbd5212988973d7cd513bc555a24a06dd2cc72e39e',
	'8a72266588ef612e2a307a78d4a903496240406ed2635e18ab918c27e8b60c40',
]);
const sha256 = (t) => createHash('sha256').update(t).digest('hex');
// Same boundaries as /\bname\b/ on the lowercase text: every word, plus every two words joined by one dot.
function tokens(lower) {
	const found = [...lower.matchAll(/[a-z0-9_]+/g)];
	const out = found.map((m) => m[0]);
	for (let i = 0; i + 1 < found.length; i++) {
		const end = found[i].index + found[i][0].length;
		if (found[i + 1].index === end + 1 && lower[end] === '.') out.push(`${found[i][0]}.${found[i + 1][0]}`);
	}
	return out;
}

test('no long dashes anywhere', () => {
	for (const s of all) assert.ok(!/[–—]/.test(s), `long dash in: ${s}`);
});

test('no other vendor or tool names', () => {
	for (const s of all) {
		for (const t of tokens(s.toLowerCase())) assert.ok(!VENDOR_HASHES.has(sha256(t)), `vendor name "${t}" in: ${s}`);
	}
});

test('example addresses and domains are reserved names only', () => {
	for (const s of all) {
		if (!/^e\.g\./.test(s)) continue;
		const domains = s.replace(/[\w.+-]+@/g, '').match(/[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}/gi) ?? [];
		for (const d of domains) {
			const ok = /\.example$/i.test(d) || /(^|\.)example\.com$/i.test(d) || /argorant\.com$/i.test(d) || /^\d/.test(d);
			assert.ok(ok, `example domain ${d} in: ${s}`);
		}
	}
});

test('every operation that spends credits or sends email says so', () => {
	const ops = new Argorant().description.properties.filter((p) => p.name === 'operation');
	const byKey = {};
	for (const p of ops) for (const o of p.options) byKey[`${p.displayOptions.show.resource[0]}.${o.value}`] = o.description;
	const spends = ['lead.reveal', 'lead.enrich', 'lead.getPhones', 'email.find', 'email.check', 'list.export', 'export.create', 'campaign.addLeads'];
	for (const key of spends) assert.match(byKey[key], /credit/i, `${key} must state its credit cost`);
	const sends = ['campaign.launch', 'campaign.resume', 'campaign.sendTestEmail', 'reply.reply', 'reply.forward'];
	for (const key of sends) assert.match(byKey[key], /send/i, `${key} must say it sends email`);
	for (const [key, text] of Object.entries(byKey)) {
		if (spends.includes(key)) continue;
		assert.ok(/free|credit|send/i.test(text), `${key} should say what it costs: ${text}`);
	}
});

test('launch and resume default to not sending', () => {
	const confirm = new Argorant().description.properties.find((p) => p.name === 'confirmLaunch');
	assert.equal(confirm.default, false);
	assert.deepEqual(confirm.displayOptions.show.operation.sort(), ['launch', 'resume']);
});

test('the node is usable as an AI tool and every operation has an action', () => {
	const d = new Argorant().description;
	assert.equal(d.usableAsTool, true);
	for (const p of d.properties.filter((x) => x.name === 'operation')) {
		for (const o of p.options) assert.ok(o.action && o.description && o.description.length > 30, `${o.value}`);
	}
});

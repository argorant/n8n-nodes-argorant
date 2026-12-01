import type { IDataObject, IExecuteFunctions, INodeExecutionData } from 'n8n-workflow';
import { NodeOperationError } from 'n8n-workflow';
import { buildCompanyFilters } from '../shared/filters';
import { simplifyCompany, simplifyPerson } from '../shared/simplify';
import { argorantPaginate, argorantRequest, chunk, splitList } from '../shared/transport';
import type { BulkHandler, ItemHandler } from './helpers';
import {
	asQuery,
	collectAcrossItems,
	enc,
	failItem,
	httpStatusOf,
	pairedFrom,
	peopleFilters,
	requireFilters,
	SCOPE,
} from './helpers';

const simplifyOn = (ctx: IExecuteFunctions, i: number) => ctx.getNodeParameter('simplify', i, true) as boolean;

// ---------------------------------------------------------------- account

export const account: Record<string, ItemHandler> = {
	async get() {
		return (await argorantRequest.call(this, 'GET', '/api/v1/account')) as IDataObject;
	},
};

// ---------------------------------------------------------------- lead

/**
 * Reveals the next people for one item's filters, 25 per call. A call can fail after earlier calls already revealed
 * (and charged) people, so the people revealed so far come back together with the error instead of being dropped.
 */
async function revealByFiltersKeepingPartial(
	this: IExecuteFunctions,
	i: number,
): Promise<{ rows: IDataObject[]; error?: unknown }> {
	const people: IDataObject[] = [];
	let summary: IDataObject = {};
	let error: unknown;
	try {
		const filters = await peopleFilters.call(this, i, 'filterSource');
		requireFilters.call(this, filters, i);
		let left = this.getNodeParameter('revealCount', i, 10) as number;
		const seen = new Set<string>();
		while (left > 0) {
			const answer = (await argorantRequest.call(this, 'POST', '/api/v1/people/reveal', {
				body: { ...filters, limit: Math.min(25, left) },
				scope: SCOPE.unlock,
			})) as IDataObject;
			summary = answer;
			const batch = ((answer.people as IDataObject[]) ?? []).filter((p) => !seen.has(String(p.record_id)));
			if (!batch.length) break;
			for (const p of batch) seen.add(String(p.record_id));
			people.push(...batch);
			left -= batch.length;
		}
	} catch (caught) {
		error = caught;
	}
	if (!people.length) {
		if (error !== undefined) return { rows: [], error };
		return {
			rows: [
				{
					returned: 0,
					credits_charged: summary.credits_charged ?? 0,
					total_matches: summary.total_matches,
					note: summary.note ?? 'No new person with a passing email matched. Nothing was charged.',
				},
			],
		};
	}
	const simplify = simplifyOn(this, i);
	return { rows: people.map((p) => (simplify ? simplifyPerson(p) : p)), error };
}

async function revealByFilters(this: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const { rows, error } = await revealByFiltersKeepingPartial.call(this, i);
	if (error !== undefined) throw error;
	return rows;
}

/**
 * Errors that every further call would get too: the key, a missing key scope, credits or a daily limit (401, 403 for
 * the scope, 402, 429), an outage the transport already retried (502, 503, 504), or no answer at all. After one of these the node stops calling and gives
 * the remaining items the same error. The node's own checks (a missing filter) concern one item only.
 */
function failsEveryCall(caught: unknown): boolean {
	if (caught instanceof NodeOperationError) return false;
	const status = httpStatusOf(caught);
	if (status === undefined) return true;
	if (status === 403) return /^The API key lacks the scope/.test((caught as Error).message);
	return [401, 402, 429, 502, 503, 504].includes(status);
}

/**
 * Whether trying the records of a failed batch one at a time can help: Argorant answered, and the answer can be about
 * one record (a person on the blocklist gives 403, a record the server cannot handle gives 500).
 */
function worthSplitting(caught: unknown): boolean {
	return httpStatusOf(caught) !== undefined && !failsEveryCall(caught);
}

type RecordRef = { value: string; item: number };

/** What one Lead > Reveal run by record IDs shares across its batches. */
interface IdRevealRun {
	itemOf: Map<string, number>;
	simplify: boolean;
	out: INodeExecutionData[];
	/** Item and error text pairs already given out, so an item gets the same error once. */
	failed: Set<string>;
}

/**
 * Every item of these records gets the error. With named, the error names the one record it is about. An item gets an
 * error that every call would get (credits, key, outage) once; an error about one record once per record.
 */
function failRecords(
	this: IExecuteFunctions,
	run: IdRevealRun,
	records: RecordRef[],
	caught: unknown,
	named = false,
): void {
	const text = caught instanceof Error ? caught.message : String(caught);
	for (const { item, value } of records) {
		const note = named ? `record ID ${value}` : undefined;
		const key = `${item}\n${text}\n${failsEveryCall(caught) ? '' : (note ?? '')}`;
		if (run.failed.has(key)) continue;
		run.failed.add(key);
		failItem.call(this, run.out, caught, item, note);
	}
}

/**
 * Reveals one batch of record IDs and adds the rows to the run's output. When the batch fails, its records are tried
 * one by one, so only the item of the failing record gets the error; a person the batch had already revealed is free
 * the second time. When splitting cannot help, every item of the batch gets the error and the error is returned, so
 * the caller stops calling for records that would fail the same way.
 */
async function revealIdBatch(this: IExecuteFunctions, run: IdRevealRun, batch: RecordRef[]): Promise<unknown> {
	let answer: IDataObject;
	try {
		answer = (await argorantRequest.call(this, 'POST', '/api/v1/people/reveal', {
			body: { record_ids: batch.map((b) => b.value) },
			scope: SCOPE.unlock,
		})) as IDataObject;
	} catch (caught) {
		if (!worthSplitting(caught)) {
			failRecords.call(this, run, batch, caught, batch.length === 1);
			return caught;
		}
		if (batch.length === 1) {
			failRecords.call(this, run, batch, caught, true);
			return undefined;
		}
		for (let n = 0; n < batch.length; n++) {
			const stop = await revealIdBatch.call(this, run, [batch[n]]);
			if (stop !== undefined) {
				failRecords.call(this, run, batch.slice(n + 1), stop);
				return stop;
			}
		}
		return undefined;
	}
	const people = (answer.people as IDataObject[]) ?? [];
	for (const p of people) {
		const item = run.itemOf.get(String(p.record_id)) ?? batch[0].item;
		run.out.push({ json: run.simplify ? simplifyPerson(p) : p, pairedItem: { item } });
	}
	const notRevealed = (answer.not_revealed as unknown[]) ?? [];
	if (!people.length || notRevealed.length) {
		run.out.push({
			json: {
				returned: people.length,
				credits_charged: answer.credits_charged ?? 0,
				not_revealed: notRevealed,
				note: answer.note,
			},
			pairedItem: pairedFrom(batch.map((b) => b.item)),
		});
	}
	return undefined;
}

export const lead: Record<string, ItemHandler> = {
	async count(i) {
		const filters = await peopleFilters.call(this, i, 'filterSource');
		requireFilters.call(this, filters, i);
		const answer = (await argorantRequest.call(this, 'GET', '/api/v1/people/count', {
			qs: asQuery(filters),
			scope: SCOPE.read,
		})) as IDataObject;
		return { ...answer, filters };
	},

	async search(i) {
		const filters = await peopleFilters.call(this, i, 'filterSource');
		requireFilters.call(this, filters, i);
		const limit = this.getNodeParameter('limit', i, 10) as number;
		const options = this.getNodeParameter('searchOptions', i, {}) as IDataObject;
		const qs = asQuery(filters);
		if (options.cursor) qs.cursor = options.cursor;
		const rows = await argorantPaginate.call(this, '/api/v1/people/search', 'people', qs, limit, 100, 'cursor', SCOPE.search);
		return simplifyOn(this, i) ? rows.map(simplifyPerson) : rows;
	},

	async reveal(i) {
		// Record IDs are handled in bulk (leadBulk.reveal); this path reveals by filters.
		return await revealByFilters.call(this, i);
	},

	async enrich(i) {
		const by = this.getNodeParameter('enrichBy', i) as string;
		const body: IDataObject =
			by === 'email'
				? { email: String(this.getNodeParameter('email', i)).trim() }
				: {
						name: String(this.getNodeParameter('name', i)).trim(),
						domain: String(this.getNodeParameter('domain', i)).trim(),
					};
		const answer = (await argorantRequest.call(this, 'POST', '/api/v1/enrich', {
			body,
			scope: SCOPE.unlock,
		})) as IDataObject;
		if (!simplifyOn(this, i)) return answer;
		const person = (answer.person as IDataObject | undefined) ?? undefined;
		return {
			found: answer.found ?? false,
			credits_charged: answer.charged ?? 0,
			...(person ? simplifyPerson(person) : {}),
			...(answer.verification !== undefined ? { verification: answer.verification } : {}),
		};
	},
};

export const leadBulk: Record<string, BulkHandler> = {
	/**
	 * Record IDs from all items go out in batches of 25; filters run per item. A failing batch, record or company
	 * costs only its own items: the other items keep the people they revealed (and paid for).
	 */
	async reveal(items) {
		const out: INodeExecutionData[] = [];
		const byFilters: number[] = [];
		for (let i = 0; i < items.length; i++) {
			if ((this.getNodeParameter('revealBy', i) as string) === 'filters') byFilters.push(i);
		}
		const idItems = items.map((_, i) => i).filter((i) => !byFilters.includes(i));
		if (idItems.length) {
			const collected = collectAcrossItems.call(this, items, 'recordIds', (v) => splitList(v));
			const ids = collected.filter((c) => idItems.includes(c.item));
			if (!ids.length) {
				const error = new NodeOperationError(this.getNode(), 'No record IDs to reveal', {
					description: 'Map the record_id of people from Lead > Search or List > Get People.',
				});
				for (const item of idItems) failItem.call(this, out, error, item);
			} else {
				const run: IdRevealRun = {
					itemOf: new Map(ids.map((c) => [c.value, c.item])),
					simplify: simplifyOn(this, 0),
					out,
					failed: new Set(),
				};
				const batches = chunk(ids, 25);
				for (let n = 0; n < batches.length; n++) {
					const stop = await revealIdBatch.call(this, run, batches[n]);
					if (stop !== undefined) {
						// Credits, key, scope, a daily limit or an outage: the later batches would fail the same way.
						failRecords.call(this, run, batches.slice(n + 1).flat(), stop);
						break;
					}
				}
			}
		}
		let stop: unknown;
		for (const i of byFilters) {
			if (stop !== undefined) {
				failItem.call(this, out, stop, i);
				continue;
			}
			const { rows, error } = await revealByFiltersKeepingPartial.call(this, i);
			for (const json of rows) out.push({ json, pairedItem: { item: i } });
			if (error === undefined) continue;
			failItem.call(this, out, error, i);
			if (failsEveryCall(error)) stop = error;
		}
		return out;
	},

	async getPhones(items) {
		const ids = collectAcrossItems.call(this, items, 'recordIds', (v) => splitList(v));
		if (!ids.length) {
			throw new NodeOperationError(this.getNode(), 'No record IDs given', {
				description: 'Map the record_id of people you found or revealed.',
			});
		}
		const itemOf = new Map(ids.map((c) => [c.value, c.item]));
		const out: INodeExecutionData[] = [];
		for (const batch of chunk(ids, 100)) {
			let answer: IDataObject;
			try {
				answer = (await argorantRequest.call(this, 'POST', '/api/v1/people/phones', {
					body: { record_ids: batch.map((b) => b.value) },
					scope: SCOPE.unlock,
				})) as IDataObject;
			} catch (caught) {
				// Numbers from earlier batches stay in the output; only the items of this batch get the error.
				for (const item of new Set(batch.map((b) => b.item))) failItem.call(this, out, caught, item);
				continue;
			}
			for (const r of (answer.results as IDataObject[]) ?? []) {
				out.push({ json: r, pairedItem: { item: itemOf.get(String(r.record_id)) ?? batch[0].item } });
			}
			if (answer.stopped) {
				out.push({
					json: { stopped: answer.stopped, summary: answer.summary, credits_charged: answer.credits_charged },
					pairedItem: pairedFrom(batch.map((b) => b.item)),
				});
				break;
			}
		}
		return out;
	},
};

// ---------------------------------------------------------------- company

export const company: Record<string, ItemHandler> = {
	async count(i) {
		const filters = buildCompanyFilters(this.getNodeParameter('filters', i, {}) as IDataObject);
		requireFilters.call(this, filters, i);
		const answer = (await argorantRequest.call(this, 'GET', '/api/v1/companies/count', {
			qs: asQuery(filters),
			scope: SCOPE.read,
		})) as IDataObject;
		return { ...answer, filters };
	},

	async search(i) {
		const filters = buildCompanyFilters(this.getNodeParameter('filters', i, {}) as IDataObject);
		requireFilters.call(this, filters, i);
		const returnAll = this.getNodeParameter('returnAll', i, false) as boolean;
		const max = returnAll ? undefined : (this.getNodeParameter('limit', i, 50) as number);
		const rows = await argorantPaginate.call(this, '/api/v1/companies/search', 'companies', asQuery(filters), max, 100, 'cursor', SCOPE.search);
		return simplifyOn(this, i) ? rows.map(simplifyCompany) : rows;
	},

	async get(i) {
		const domain = String(this.getNodeParameter('domain', i))
			.trim()
			.replace(/^https?:\/\//i, '')
			.replace(/^www\./i, '')
			.replace(/\/.*$/, '');
		const limit = this.getNodeParameter('previewLimit', i, 5) as number;
		const answer = (await argorantRequest.call(this, 'GET', `/api/v1/companies/${enc(domain)}/people`, {
			qs: { limit },
			scope: SCOPE.search,
		})) as IDataObject;
		if (!simplifyOn(this, i)) return answer;
		const companyRow = (answer.company as IDataObject | null) ?? null;
		return {
			found: Boolean(companyRow),
			...(companyRow ? simplifyCompany(companyRow) : { company_domain: domain }),
			people_count: answer.people_count ?? 0,
			with_work_email: answer.with_work_email ?? 0,
			people_preview: ((answer.people as IDataObject[]) ?? []).map(simplifyPerson),
		};
	},
};

// ---------------------------------------------------------------- email

export const email: Record<string, ItemHandler> = {
	async find(i) {
		return (await argorantRequest.call(this, 'POST', '/api/v1/email-finder/find', {
			body: {
				first_name: String(this.getNodeParameter('firstName', i)).trim(),
				last_name: String(this.getNodeParameter('lastName', i)).trim(),
				domain: String(this.getNodeParameter('domain', i)).trim(),
			},
			scope: SCOPE.unlock,
		})) as IDataObject;
	},

	async check(i) {
		const address = String(this.getNodeParameter('email', i)).trim();
		const answer = (await argorantRequest.call(this, 'POST', '/api/mcp/email/verify', {
			body: { email: address },
			scope: SCOPE.unlock,
		})) as IDataObject;
		const rest: IDataObject = { ...answer };
		delete rest.ok;
		delete rest.quota;
		return rest;
	},
};

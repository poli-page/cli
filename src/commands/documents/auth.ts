import { resolveAuth } from '../../auth.js';
import { readCloudLink } from '../../manifest.js';

export interface DocumentsAuth {
	authorization: string;
	/** The session's organization; an API key carries its own. */
	orgIdHeader: string | undefined;
}

/**
 * The credentials of a `documents` command: an API key anywhere, or a session
 * inside a linked project (the link names the organization).
 */
export async function resolveDocumentsAuth(
	options: { cwd?: string; homeDir?: string } = {}
): Promise<DocumentsAuth> {
	const manifestOrgId = (await readCloudLink(options.cwd ?? process.cwd()))?.orgId;
	try {
		const auth = await resolveAuth({ manifestOrgId, homeDir: options.homeDir });
		return { authorization: auth.authorization, orgIdHeader: auth.orgIdHeader };
	} catch (err) {
		if (err instanceof Error && /isn't linked/i.test(err.message)) {
			throw new Error(
				'Run this command inside a linked project, or set POLI_PAGE_API_KEY for api-key mode.'
			);
		}
		throw err;
	}
}

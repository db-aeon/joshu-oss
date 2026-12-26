/**
 * Composio connected-account listing with server-side ACTIVE filter.
 * Without `statuses: ['ACTIVE']`, INITIATED/EXPIRED OAuth junk can fill page 1
 * and make live connections look disconnected.
 */
import { composioClient } from "./client.js";

export type ComposioConnectedAccountRow = {
  id: string;
  status?: string;
  toolkit?: { slug?: string };
  authConfig?: { id?: string; isDisabled?: boolean };
  isDisabled?: boolean;
  createdAt?: string;
  appName?: string;
  appUniqueId?: string;
};

/** The toolkit slug of an account, in lower case ("" when Composio gives none). */
export function connectedAccountToolkitSlug(row: ComposioConnectedAccountRow): string {
  return row.toolkit?.slug?.toLowerCase() ?? row.appUniqueId?.toLowerCase() ?? "";
}

/** One page holds every account of a box. The Composio default page is smaller. */
const ACCOUNT_PAGE_SIZE = 100;

export type ListActiveConnectedAccountsParams = {
  userIds: string[];
  toolkitSlugs?: string[];
};

export async function listActiveConnectedAccounts(
  params: ListActiveConnectedAccountsParams,
): Promise<ComposioConnectedAccountRow[]> {
  const composio = composioClient();
  const listFn = (
    composio.connectedAccounts as {
      list: (
        params: ListActiveConnectedAccountsParams & { statuses?: string[]; limit?: number },
      ) => Promise<{ items?: ComposioConnectedAccountRow[] }>;
    }
  ).list;

  const result = await listFn({ ...params, statuses: ["ACTIVE"], limit: ACCOUNT_PAGE_SIZE });
  return result.items ?? [];
}

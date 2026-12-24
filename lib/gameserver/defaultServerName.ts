/**
 * The name a new server gets when it is provisioned. The worker sets it
 * (`lake-worker` → `order.service.ts` / `pterodactyl.service.ts`); keep both in sync.
 *
 * Used to tell a name the user never touched from one they chose themselves.
 */
export function defaultServerName(gameName: string): string {
    return `${gameName} Gameserver`;
}

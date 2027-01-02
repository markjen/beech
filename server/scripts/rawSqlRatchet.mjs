// Raw-SQL ratchet (Firestore migration plan §3.1, #330): count database
// query call expressions in server/src outside db.ts, store/, and migrate/
// — the code
// still to extract behind BeechStore. The count must equal BASELINE
// exactly: above means regrowth, below means extraction landed without
// lowering the baseline in the same PR (which would let it regrow).
//
// Counting is AST-based (TypeScript compiler API), not grep: a call counts
// when it is `something.query(...)` where the receiver is not `*.req`
// (Hono's c.req.query HTTP-parameter accessor — 58 sites — is not SQL).
// Comments and strings mentioning .query don't count. migrate/ is excluded
// like store/: it is offline migration tooling (catalog/source reads for
// the Firestore copy, plan §8), never imported by the server runtime
// (guarded in test/migrate.test.ts) and never extracted behind BeechStore.
// Baseline measured
// 2027-01-01 at e683811: 544. Stage 3 wave 1 (reads) extracted 7 sites
// (accounts.sessionUser, money.balance x3, beaches.byId/byCode via
// shoreGraph, readModels.voteCounts): 537. Wave 2 (beaches/social)
// extracted 12 (beaches.star/unstar/listFavorites, beaches.linkNeighbors
// x4, readModels.voteCount/myVote/toggleVote x3): 525. Push claim tokens
// (migration 58) consolidated the claim mark+state writes into one
// statement: 524. Wave 3 (comms) extracted 12 (inbox trim+page+summary,
// markRead, appendInbox, reportNote x2, block x2, unblock, listBlocks,
// isBlocked): 512. Wave 3 (economy/money) extracted 25 (trade-in, gift,
// credit-shop claim, credit/clawback, royalty award/reverse/lock,
// /credit + gift-card balance): 487. Wave 4 (accounts/auth) extracted 27
// (sign-in find/create x2/rename/email/home/session/prune, Apple token
// store, logout, profile update, edit claim x2 + heartbeat x2 +
// requireEditToken, link issue x2/lookup/consume/profile/session, delete
// Apple-token read, identities list, attach x2, attach email): 460.
// Wave 4 (beaches CRUD + shoreWalk) extracted 25 (allowance/count/
// homeOf/mine, myBeaches, create/patch/delete, public anchor,
// ratingOf/isNewAccount/mine-rating, visit tx x4, shore
// linked/nextStretch x5): 435. Wave 4 (catalog/submissions) extracted 20
// (comments x4, creatorForItem, submission create x3, creator/admin
// list+detail, review link+apply x5, offers/offer x2, offerById, price
// history): 415. Wave 5 (payments/webhooks) extracted 47 (store settle
// x3, web grant/cancel/create/attach/drop/lookup x11, Xsolla/Stripe
// webhook find/user x3, Steam identity/create/attach/drop/read/settle/
// cancel x8, promo load/claim/preview x6, gift-card state/redeem x3,
// refund tombstone/revoke effects x8, pack grant/refund components x3,
// admin gift-card issue, Steam refund-sync mark): 368. Wave 5
// (save/editor + inventory reads) extracted 25
// (sendBeach load, save lease/probes/epoch/update/exists x6, overBag
// stored/owned/elsewhere x5, sections tx x5 + sectionCounts x2,
// pierCounts, inventory, trade-bag lots/uniques x2, liveBeach lease
// take/give-up x2): 343. Wave 5 (merch + admin) extracted 30
// (merch queue/tick x21, admin search/detail/audit/suspension x9): 313.
// Wave 6 (gameplay) extracted 49 (pets aggregate: animals.ts 43 +
// app.ts pet routes 5 — beach/session lookups via beaches.byCode /
// accounts.sessionUser, feed/return transactions as pets.tossSnack/
// returnSnack; readModels.leaderboard 1): 264.
// Wave 7 (push + live + shore) extracted 38 (push.ts x10, app push/
// prefs x5, liveBeach x9, shoreSite x12, shareMeta x1, guide x1): 226.
// Wave 8 (admin remainder + ledger) extracted 47 (adminApp.ts 46 +
// ledger.ts 1): 179.
// Wave 9a (app gameplay part 1) extracted 61 (checkpoints incl.
// auto-save/copy, castle designs, pulls + paid pulls, dig finds/pane,
// guide + referrals, shore-account auth, itemSubmissions sessions):
// 118. Wave 9b (final extractable remainder) extracted 35 (player
// lock x2, dev age/grant x5, away/seen x2, neighbor requests/
// unlink x8, code rotation x2, pier land/lift x5, copy source/
// write-onto/copy x9, shore summary x2): 83. Merge extraction
// (§5.1, PR #370) extracted 78 more (accountMerge behind
// accounts.planMerge/executeMerge; its app lock-loop site is one of
// wave 9b's player-lock x2, so the two waves overlap by 1): 5.
// Remaining is only §5 saga work (system-message fan-out 2, admin
// beach delete 1, delete account 1) + the migrations runner 1 —
// zero extractable sites remain; ratchet zero needs the remaining
// sagas plus the explicit migrations exclusion, not another
// extraction wave. §5.4 deletion/system-message sagas extracted
// those 4 (accounts.deleteAccount, admin.deleteBeach,
// admin.sendSystemMessage in store/pgDelete.ts): 1, and that last
// site is the migrations runner itself — schema tooling that runs
// before any store exists, never extracted behind BeechStore — now
// excluded explicitly below, like db.ts/store//migrate/: 0.
// When extraction PRs lower the count, lower BASELINE in the same PR.
import ts from 'typescript';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BASELINE = 0; // §5.4 sagas landed; migrations runner excluded, see history above

const srcDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

function tsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return tsFiles(path);
    return e.name.endsWith('.ts') ? [path] : [];
  });
}

export function countRawSqlSites() {
  let total = 0;
  const perFile = new Map();
  for (const file of tsFiles(srcDir)) {
    const rel = relative(srcDir, file);
    // migrations.ts is excluded: it is the schema runner (its one
    // .query reads schema_migrations before any store can exist),
    // offline tooling like migrate/, never app code awaiting extraction.
    if (rel === 'db.ts' || rel === 'migrations.ts' || rel.startsWith(`store/`) || rel.startsWith(`migrate/`)) continue;
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    let n = 0;
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'query'
      ) {
        const receiver = node.expression.expression;
        const isReqQuery = ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'req';
        if (!isReqQuery) n++;
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (n) perFile.set(rel, n);
    total += n;
  }
  return { total, perFile };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { total, perFile } = countRawSqlSites();
  console.log(`raw SQL query sites outside db.ts + migrations.ts + store/ + migrate/: ${total} (baseline ${BASELINE})`);
  if (total > BASELINE) {
    console.error('Ratchet failed: new raw SQL outside the store boundary. Add a BeechStore command instead (plan §3).');
    for (const [file, n] of [...perFile].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.error(`  ${file}: ${n}`);
    process.exit(1);
  }
  if (total < BASELINE) {
    console.error(`Ratchet failed: count ${total} is below baseline ${BASELINE}. Lower BASELINE to ${total} in scripts/rawSqlRatchet.mjs in the same PR that extracted the SQL, so the count cannot regrow into the gap.`);
    process.exit(1);
  }
}

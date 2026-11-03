# Stage 1D live acceptance checkpoints

These are observed checkpoints, not a claim that Stage 1D is complete.

## 2026-11-03: native empty-send, Impersonate and user-tail reply

7daf6c06d: isolated branch88657f7c-ecc7-477b-997a-ca04d6a2feb6, Impersonate6ebf7962-d46d-4dbe-ab83-e8ea02e09b7c filled composer only/10messages unchanged. Empty-sendb4372894-a77c-4961-b882-7b9c28d2c533 added one assistant/no user. Freshappend5e7af82d-b279-4b9f-9726-62d4ab4553c1 and user-tail Regenerate28f6d607-ad92-4a2f-bffb-d16647bc5cc5 retained the same user UUID; each turn completed13jobs. Rendering-only swipe defaults had incorrectly invalidated old messages during deletion; predicates/counters now read-only, fresh deletion passed. Genuine inherited keyword hand-edit mismatch still fails closed. Final13messages/6users persisted on reload/no toasts. Parent restored, testbranch recycled(deleted_at1793694957731/revision9), originals39components/36lore unchanged, quick_check ok/FK0. Core142/2076 and Browser324/2057 passed. Backend PID36560/session96998 runs7daf6c06d. Advanced native options and broader acceptance matrix remain open.

## 2026-11-03: native Continue with retry across server restart

55a6b07ab adds durable Continue/user-tail reply. Branchb761c08f-d6be-4149-a994-c0526809b7c4 runf112c4a2-cee0-4ac9-82ad-b70235c36cb4: first3attempts exposed Gemini model-tail rejection; explicit user-role continuation policy fixed it. Restart during waiting_retry resumed attempt4; all13jobs succeeded. Original selected-prefix preserved exactly,10messages retained,3/3 persisted after reload. Parent restored and only testbranch recycled(deleted_at1793693465569/revision4). All39original components and36lore unchanged; quick_check ok/FK0. Full Core140/2060 passed before final one-test refinement; final focused Core2/69 passed. Browser324/2057 passed. User-tail reply live acceptance remains open. Final backend PID48076/session9375 loads committed55a6b07ab.

## 2026-11-03: durable native Regenerate and historical picker

d2c6e8d10 fixes native Regenerate browser bypass and enables existing historical variants in the picker. Core140suites2054tests/session22808; Browser324files2057tests/session49540 passed. Branchba25c11a-9697-40b2-b946-0525fcad565a: corrected Regenerate94d87e84-4304-4a11-9a8c-02ae94cfb28b retained original variant/message ID. Historical Go selected0e812b6d-1c56-4b2a-9df5-795923455ec1 and queued090906fa-e6fd-4423-ace3-ee11399b195f: two-turn rebuild22jobs all succeeded attempt1; selection retained on reload, invalid selected effects0. Latest Regenerate493c3d7b-eb36-44fb-bb7e-4f8f2d5beeaa displayed2/2 immediately. Parent10messages/collapsed Tracker restored; branch recycled(deleted_at1793692615571). Original39components/36lore unchanged; quick_check ok/FK0/no new sampled warnings/errors after fix. Earlier native fallback conflict preserved committed reply and is recorded in archive. Continue/other foreground routing and pruned-effect UI remain open.

## 2026-11-03: real Narrator→Architect→Narrator tool round

Branchfc9777ad-6e2e-4f67-8f8e-176eb6e83528/runffa115ac-8b91-4436-bd37-cf6e20e59cdf: one committed CreateAreaMap call created four-roomINTERIOR LOC:140 and parentLOC:133 SUBINTERIOR gateway. Player remainedMarketSquare/Day1,12:05PM. All13jobs succeeded attempt1. Six completed/reported OpenRouter/google/gemini-3.5-flash-lite requests; Narrator12→14messages proves resumed round, with Architect dispatches measured separately. Native Prompt inspector displayed committed transcript(1)/all6accounting records before and after reload. Parent10messages/collapsed Tracker restored; branch recycled(deleted_at1793691247364). Original39components/36lore unchanged; quick_check ok/FK0/no sampled warning/error. No code change, test rerun, restart, migration or push. Other-provider/media and remaining fault/restart/swipe/storage/growth gates remain open.

## 2026-11-03: scheduled World/Evolution and native schedule inputs

8b2a4b79d fixes browser prompt() failure using native input dialogs; Browser324files2057tests/session95528 passed. Branchde2a0090-b69b-42f7-9172-31696fd273da clock+1day/native World due override generated two Narrator turns7a930429-2280-472b-a5be-1186be7400a7/61ba9679-30de-4f7a-ace7-00d6081bf408, each13jobs succeeded attempt1. First scheduled World report and both interval maps changed; second due Lorebook Agent completed(no content change). Eleven completed/reported OpenRouter/google/gemini-3.5-flash-lite requests. UI processing barrier observed; ledger proves next run creation followed first finalization, not forced overlap while still pending. GlobalOFF/original payload restored(revision325); parent10messages/collapsed Tracker restored, branch recycled(deleted_at1793666016973). Original39components/36lore unchanged; quick_check ok/FK0/no sampled warning/error. No restart, migration or push. Forced-overlap/failure/restart, other-provider/media/tool-round, historical-pruned-swipe/storage/growth gates remain open.

## 2026-11-03: real-provider World/Evolution and saved Undo/Redo

Branchc15c7aeb-c5e6-4a11-aff0-dc918a5b7c86: Worldruna54b45e1-defe-4c9e-9c26-c90b300b8761 createdWORLD:124; Evolution3492a84e-7c56-42a8-a2ec-b6a023361644 valid zero-time noop; after native sandbox+2h, Evolutiondc0c31e3-17ad-446c-8b03-3b71b770dd4d changedLOC:117. All OpenRouter/google/gemini-3.5-flash-lite, finalized/succeeded attempt1 with reported usage. Native Undo restored exact pre-pass body checksum; Redo restored exact completed checksum with requestcount still3. Reload retained02:05PM and result. Parent10messages/collapsed Tracker restored; branch recycled(deleted_at1793665517803). Original39components/36lore unchanged; quick_check ok/FK0; no sampled warning/error. No source changes, test rerun, restart, migration or push. Scheduled due/barrier, other providers/media/tools and wider fault/growth/swipe/storage gates remain open.

## 2026-11-03: mounted Campaign Records owner

5b0c23fd7 local/unpushed. Browser323files2050tests/session59249 passed; Core138suites2037tests/session19878 retained backend baseline. IAB2/tab3 fresh startup10messages/no toast or sampled warning/error. Native Records/Refresh retained Locations/NPCs, three NPC cards and Sera detail with display macros expanded. Manager/empty Library opened/closed. Inline raw-macro draft survived refresh, then Cancel discarded it. Collapsed Tracker restored. Original39component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0. Runtime callbacks0sites/0fields, shared module removed. No paid call, restart, migration or push. Final acceptance gates remain open.

## 2026-11-03: direct settings and Evolution controls

65b5fe81a local/unpushed. Browser322files2045tests/session73013 passed; Core138suites2037tests/session19878 retained backend baseline. IAB2/tab3 fresh reload10messages/no toast. Settings/Persistent Maps/Evolution opened; native Refresh retained two mapped sites and their1h/8h automatic cadence. Connections rendered feature slots/saved-profile control; closed without writes. No new sampled warnings/errors; one historical lifecycle fetch error predates reload. Original39component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0. Runtime callbacks11sites/2fields remain. No paid call, restart, migration or push; chat-switch mutation/fault/provider acceptance remains open.

## 2026-11-03: direct map-inspector dependent refresh

b79b4d08e local/unpushed. Focused4files73tests and full Browser319files2036tests/session37049 passed; Core138suites2037tests/session19878 retained backend baseline. IAB2/tab4 fresh reload10messages/no toast or sampled warning/error. Testford Visuals/Map and native map inspector opened/read/closed; restored Records/Tracker/collapsed layout. No map mutation or paid request; post-write refresh branch was not exercised live by this smoke. Runtime callbacks16sites/3fields remain; backendPID32344/session72939 unchanged.

## 2026-11-03: direct NPC dialog, scoped drafts and relationship controls

a1bd1435d local/unpushed. Browser319files2036tests/session15807 passed; Core138suites2037tests/session19878 retained backend baseline. New serverPID32344/session72939 after old handle/listener absent; all five database/runtime stages ready, webpack7007ms/listening8000. IAB2/tab4 clean startup10messages/no toast or sampled warnings/errors. Native branch25efc11c-3666-499f-a537-be330b7c808e/NPC:112: inline draft survived catalog refresh and stayed out of committed dialog text. Save and second-edit Close persisted both markers/revision1→3; stale inline draft cleared after acknowledgement. Branch-only relationship enable rendered tiers/sliders; keyboard friendship4 committed in SQLite and retained on reopen. Returned to parent10messages/collapsed Tracker, branch recycled(deleted_at1793663635511). Original39component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0. No paid call, migration or push. Failed-write/late-preview/refresh-only errors are automated fault coverage. Callback inventory20sites/4fields remains.

## 2026-11-01: direct Location dialog and repeated writes

3d9ab8e37 local/unpushed. Browser317files2026tests/session56683 passed; prior Core138suites2037tests/session19878 retained backend baseline. IAB2/tab4 fresh startup10messages/no toast or sampled warnings/errors. ParentLOC:16 detail/edit/Cancel/reopen retained7745characters and MAP with images disabled. Native branchb3818add-dc68-4e96-a64c-b8bb7e68db1e clonedLOC:103 revision1; two acknowledged saves in the same dialog advanced to revision3, retained both markers and unchanged MAP checksum. Parent10messages/collapsed Tracker restored; branch recycled(deleted_at1793570120245). All39original component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0. No paid call or backend restart. Conflict drafts, stale targets and failed reinspection are automated fault coverage, not induced live conflicts. Remaining callbacks26sites/5fields.

## 2026-11-01: direct Player Card dialog

f65f1a9ba local/unpushed; full Browser315files2011tests/session48997 passed. Core138suites2037tests/session19878 retained backend baseline. IAB2/tab4 existing44message campaign8ea90652-a8c8-4d9d-9224-6e7730b0f462: Cormac Full PC Card rendered; Edit Text local marker Cancel/Close/reopen retained2378character original bio. No original data changed. Test branche37ab609-868e-4db2-8b69-49a425b3728c had no Player Card and was recycled(deleted_at1793569200100), no global library writes. Parentd11d1a20-1bc7-43ca-b830-8fdbb22c54f8/10messages/collapsed Tracker restored; no toast or sampled warnings/errors. All39original component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0. Failed-save Close draft retention and stale-editor/AI-pane races are automated coverage; no live conflict induced or paid request. Remaining callbacks29sites/6fields.

## 2026-11-01: native layout-reset registration

9647c533b/5ac0b89fa local/unpushed. Full Browser313files2003tests/session41445 passed; retained Core138suites2037tests/session19878 backend baseline. Fresh supported IAB2/tab4 startup10messages/no toast or sampled warning/error. Native /multihogresetui help and /rpgresetui,/rtresetui aliases appeared on typing plus Space. Did not execute layout reset; composer cleared. Mounted-panel map-availability rejection is covered by focused scene11tests. Shared runtime callbacks35sites/7fields remain; wider gates open.

## 2026-11-01: direct CYOA and scoped skeleton owners

542174296 and072ca9234 are local/unpushed. Browser311files1993tests/session62496 then312files1999tests/session13528 passed. Core138suites2037tests/session19878 retained backend baseline. Supported IAB2/tab4 fresh startup10messages/no toast. CYOA dialog local prompt draft Cancel/reopen discarded the marker and retained3534character prompt. World Progression skeleton status displayed No skeleton generated; folded and closed settings afterwards. No sampled warnings/errors. Original39component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0. PID33204/session36172 unchanged; no paid call, backend restart, migration or push. Shared runtime callbacks38sites/8fields remain.

## 2026-11-01: direct scene ownership

c6ba75bbf is local/unpushed. Browser310files1989tests/session56800 passed; Core138suites2037tests/session19878 retained backend baseline. Scene Visuals/Map, detach/reattach, inspector and independent branch navigation passed before interruption. Resumed server PID33204/session36172 after former listener disappeared; fresh IAB2/tab4 startup clean. Test branch aff414b1-6913-4cd2-b948-91486fa90272 is recoverably recycled(deleted_at1793568051402), parent retained, quick_check ok. Callback inventory50sites/11fields remains; no paid call, migration or push.

## 2026-11-01: direct generation-progress ownership

9c619f07c removes8shared runtime fields; aef02aa55 fixes retry deduplication to use public job attempts. Browser310files1985tests/session95973 passed. Core138suites2037tests/session19878 remains the prior backend baseline; no backend change/restart. Sole listener0.0.0.0:8000/PID948 verified, backend16cd7855d/session5549 unchanged. Supported IAB2/tab2 reload loaded original10messages/no toast or sampled errors. On native branchfdf786a2-e68c-4954-ae1f-47bf82711e8a, real OpenRouter/google/gemini-3.5-flash-lite Narrator14fd5c8f-a10b-4c2b-9195-04a3f2919684 finalized with all13jobs succeeded/attempt1; actual Narrator/Tracker/Map Updater requests recorded completed usage. Regular Update queued manual Tracker222c799e-7a8f-4928-8d13-ec415eee755f: working text and Tracker Stop display:flex observed, then terminal Tracker/Agent Stop display:none. Manual job succeeded/attempt1 with reported usage. Parent10messages/restored collapsed Tracker, test branch recycled(deleted_at1793500346074); original39component payloads/campaign revisions and36lore revision/body hashes unchanged, quick_check ok/FK0. Active Agent Stop was not sampled during its brief pass; manual Tracker busy and terminal cleanup were observed. Repeated failures are automated coverage, not a live induced failure. Remaining callback inventory89sites/14fields; broader acceptance remains open.

## 2026-11-01: action-bridge retirement and direct UI owners

d3fd53a21 is local/unpushed. Browser309files1977tests/session34399 passed. The action bridge/proxy/registry is deleted and production-root guards enforce0sites; runtimeState115sites remain. Core138suites2037tests/session19878 is the prior backend baseline; backend16cd7855d/PID948/session5549 unchanged, no restart or paid call. After reacquiring the same stale IAB2/tab2 handle, reload loaded original10messages/no toast. Tracker CHARACTER/TIME/QUESTS/XP rendered; Category Settings opened/closed without edits; raw/rendered switching retained the acknowledged memo. Agent records, NPC expansion, Sera Venn portrait-dialog open/cancel, Visuals/Map and Testford core expansion worked. Restored category folds, Tracker mode and collapsed layout; final reload10messages/no sampled warnings/errors. Original39component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0. This does not constitute location-image editing or blank-onboarding live acceptance, callback retirement, or the final provider/fault/growth matrix.

## 2026-11-01: provider accounting and fresh startup

16cd7855d is local/unpushed. Core138suites2037tests/session19878 and Browser307files1970tests/session55292 passed. Server PID948/session5549 started from df4133c21 with the exact backend contents committed as16cd7855d; all five stages ready, webpack8008ms, listening0.0.0.0:8000. Fresh supported IAB2/tab2 startup and final reload showed original10messages/no toast; sampled warnings/errors empty. The initial attempt arrived before listening; the generated error page was URL-policy-blocked, while a fresh normal localhost tab succeeded without bypass.

Native test branch21add1c9-eb5a-4472-b34f-b282f1993674 ran real OpenRouter Narrator41515e96-185d-4deb-9347-d947f4be4011; all13jobs succeeded. Narrator, State Tracker and Map Updater each recorded completed numeric-only footprint and actual usage(total12653/7672/6125tokens). Prompt inspection visibly displayed all3records. Returned to parentd11d1a20-1bc7-43ca-b830-8fdbb22c54f8 and recoverably recycled the branch(deleted_at1793498820108). All39 original component payload hashes and36lore revision/body hashes match, original campaign revisions unchanged; global313 remains the earlier reversible preference revision, checksum restored. quick_check ok/FK0. This does not cover other provider formats, real media/tool rounds, World Progression/Map Evolution model runs, pruned historical swipe UI, or the final browser-storage audit.

## 2026-11-01 record: component-only store, Oct31 live verification

0b4238cdf commits the exact Oct31-tested projection retirement after the usage-limit approval failure prevented the original Git command from executing. Full Browser307files1970tests/session69279 passed; Core137suites2016tests/session36419 predates the browser-only store change. Oct31 IAB2/tab2 reload loaded original10messages/no toast, Tracker CHARACTER/TIME/QUESTS, and scoped Lorebook Locations/NPCs with existing active entities. Restored collapsed Tracker; sampled warnings/errors empty. All39 original component hashes/campaign revisions and36lore revisions/body hashes unchanged; quick_check ok/FK0. Backend then remained d427bcdd8/PID18380/session27136, no restart or paid call. These observations are retained as dated evidence, not claimed as a fresh Nov1 provider run. Atomic visual-refresh rejection, late scope arrival, blank campaign defaults and immutable component reads are automated tests.

## 2026-10-31: snapshot API retirement and retained memo writer

dfdffd012 is local/unpushed. Browser307files1968tests/session49317 and Core137suites2016tests/session36419 passed. Rebound stale IAB2/tab2, reloaded browser-only cleanup and verified original10messages/no toast. Native branch e1ef2913-8ae2-4d66-98df-1f007b84f351 received a raw memo acceptance marker through the600ms writer: Tracker1→2; five other component revisions/checksums unchanged. SQLite and reload both retained the marker. Restored rendered/collapsed UI and parent d11d1a20-1bc7-43ca-b830-8fdbb22c54f8, then recycled only the test branch(deleted_at1793471046474). Final original39component payloads/campaign revisions and36lore revision/body hashes unchanged; quick_check ok/FK0, sampled warnings/errors empty. No paid call or backend restart. [Coverage mapping](stage1d-snapshot-api-retirement.md) explains replacement of obsolete API fixtures; the remaining internal flat compatibility projection is still open.

## 2026-10-31: direct help and settings navigation

7aeea6cac is local/unpushed. Full Browser306files2003tests/session90650 passed; Core137/2016/session5492 predates this browser-only slice. Rebound stale IAB2/tab2 and reloaded: original10messages/no toast. Settings → Lorebook Agent → Documentation opened the native popup and visibly showed read_entry, compact ID and complete catalog. Dismissed it; State Tracker Configure switched to Connections and opened the state_tracker drawer without a timer. Restored General tab and closed settings; final sampled warning/error logs empty. Image-file/drop and deselection lifecycle checks are automated, not a new live image upload. Preservation check:39 baseline component payload hashes and original campaign revisions unchanged,36 lore revision/body hashes unchanged, quick_check ok/FK0. No paid call or campaign mutation. Backend d427bcdd8/PID18380/session27136 unchanged; no restart, migration or push.

## 2026-10-31: direct card-service ownership

c7f17853e is local/unpushed. Browser304files1991tests/session60265 passed. Reloading supported IAB2/tab2 settled at the original10messages, Tracker present, no toast and no sampled warning/error logs. The TIME card was initially hidden by the already-collapsed Tracker panel; after expanding the panel, clicking TIME produced rt-collapsed, clicking again restored rt-section-card. Restored the original collapsed panel layout. No paid call or campaign edit. Sole listener0.0.0.0:8000/PID18380 unchanged; backend d427bcdd8/session27136, browser changes require no restart. These checks cover live renderer/collapse owner imports, not a fresh manual Tracker provider run; that service's forwarding/acknowledgement outcomes are covered by tests and its earlier live pass remains historical evidence.

## 2026-10-30: library identity → Player Card → real Tracker

Final automated baseline on ea26ae718: Core136suites2010tests/session56400 exit0, Browser295files1955tests/session12749 exit0. Same-chat installed-card replacement is now fenced before follow-up; this guard is automated, not a second paid live run. Backend remains248d8f6c5/PID44580/session8377; browser guard needs reload only. Entrypoint/panel getSettings handoff0 is delivered; broad facade retirement is still partial.

ff22bb3cb/248d8f6c5 are local/unpushed. Isolated branch3ff03fb8-9abd-419d-b764-247c070b9366 from d11d1a20-1bc7-43ca-b830-8fdbb22c54f8 saved Sera to the initially empty library. Play as PC acknowledged the server-resolved identity, then finalized Tracker run90e7b3e0-e64b-4c15-9aaf-52a21e2ede8d through OpenRouter/google/gemini-3.5-flash-lite. Reload verified Sera's Player Character card plus Rogue mechanics, inventory and abilities, without appending chat messages. Existing-card overwrite No was verified without another request. One bounded paid request; no balance/cost claim. Automated fixtures cover immutable source/revision/load guards, exact retries, malformed acknowledgement, navigation, rollback, restart, corrupt-primary replay and real HTTP queue execution. Card installation and Tracker follow-up are separately acknowledged operations; partial failures are reported explicitly.

Removed only the test library copy via core popup; recycled the branch and returned to parent. Sparse cleanup required248d8f6c5 so the last removal omits the empty factory-default override. Final UI save/remove verified that behavior, without SQL repair. All33 pre-test component payload checksums and29 original lore entries match data/stage1d-library-player-baseline.json; original campaign revisions unchanged. Global307→311, original checksum b8f6da2f71ec3fe476b438df05286a6421f925c4fd1be131a2d413f99b0f4ebb restored. Parent10messages/Cormac Fighter/rendered LIVE Tracker, library empty, quick_check ok/FK0. Test branch stays recoverable. Existing seven-day terminal-run retention pruned old diagnostic runs/jobs during new activity; current3finalized/26succeeded jobs/1utility/images0, without changing original chat/campaign/lore content.

Deployment33972/session24358 on ff22bb3cb: five stages/webpack7704ms. Final44580/session8377 on248d8f6c5: exact Node/server.js --browserLaunchEnabled false/sole0.0.0.0:8000, five stages/webpack7659ms. No error toasts. Retained console warnings: known native itemized-prompts object key17:08:36.552Z; lifecycle fetch failure17:12:05.281Z across restart. Do not claim final console/storage/restart acceptance from this slice. Full Core136suites2009tests passed before the sparse follow-up; full Browser295files1954tests passed on the follow-up. Final core rerun and active baseline supply the latest count. Entrypoint/panel facade handoff0; remaining general readers/callbacks and final provider/fault/growth gates remain open.

## 2026-10-30: remaining panel preference and delta owners

Final e92aeeab3 deployment check: exact PID31804 command includes --browserLaunchEnabled false and is the sole0.0.0.0:8000 listener. Fresh browser DOM shows loader absent,10 chat messages, rendered Tracker present and no toast messages. Console retains one lifecycle Failed to fetch at16:48:08.743Z across the deployment/reload sequence; do not label that final console entirely empty or infer its cause. Earlier settled pre-restart console reads were empty. Active plan protected-text SHA remains eb95636896e450e6a8021d65c7783573f58283fba3bab76e695a91299b820307; all219 archived historical source records compare verbatim to27dadf5c9.

e28400b66/e92aeeab3 are local/unpushed. Initial markup reads declared component fields, never a mutable settings snapshot. Cleanup controls and direct lookback use native owning queues; Scene mode refreshes after acknowledgement. Delta clears only lastDelta and retains exact failed requests; its rollback/navigation/retry evidence is automated, not a live destructive clear. Close-panel counting no longer writes SQLite. Panel getSettings expressions6→1; Library→Player Card still needs retirement.

Supported IAB2/tab2 saved lookback0 and verified it after reload, then restored5. Cleanup threshold450/interval3/threshold-mode false survived reload, including dimmed disabled threshold row. Restored300/0/true. Visuals/Map showed Testford, survived reload and was restored to Campaign Records; ended on rendered LIVE Tracker. All component payload checksums exactly match data/stage1d-panel-controls-baseline.json, campaign revisions unchanged, only global revision300→307. quick_check ok/FK0;6 finalized Narrator runs/65 succeeded jobs/1 succeeded utility/images0 unchanged. No paid call, chat/lore-body change or live delta clear.

First restart: exact idle PID32400→40264/session99546 on e28400b66, five stages ready, webpack5940ms. One native-settings revision-conflict/save toast appeared on reload at16:37:19.772Z, then browser inspection timed out. Reset/rebind of the same browser tab restored access; settled subsequent reloads had empty warning/error logs. No speculative native-settings fix; broader restart/multi-tab gate stays open. Final restart: exact idle PID40264→31804/session40113 on e92aeeab3 with automatic browser launch disabled, five stages ready, webpack5818ms/listening8000. Core135suites2001tests passed; Browser293files1948tests passed; final focused panel tests passed after equivalent contract extraction. Full core report predates that extraction. Broader final live/provider/fault/growth acceptance remains open.

## 2026-10-30: scoped NPC relationships and branch navigation

Final console caveat: two localforage non-string-key warnings occurred during recoverable test-branch deletion. Source inspection identifies structured CHAT_DELETED payloads passed as itemized-prompt storage keys and a still-live SillyTavern_Prompts browser authority. Prompt inspection/storage retirement is an open gate; this bounded live acceptance does not prove clean browser storage. Original component/lore checksums remain unchanged, and no cache was purged.

Backend0a2b38b1e deployed as PID32400/session81836 after exact idle/health/process/port validation; five stages ready, webpack6587ms,0.0.0.0:8000 verified. Browser50d51a200/db482a02e/70b17a4a6 loaded through reloads. Test branch1b32ccf6-ba5e-45f1-9612-6c163e201401 opened by UUID, inherited campaign/scoped lore and survived reload. First branchc5a13617-5f32-4d8f-8604-d1838a191d28 had exposed UUID-as-filename loading failure;50d51a200 fixes it, with regression tests. Name-appended cloned books then exposed category UI coupling;db482a02e groups normalized NPC/LOC/FAC/etc categories and leaves explicit WI/custom rows separate. Reload verified populated friendly headers without duplicate empty NPC/Locations groups.

Relationships enabled only on the isolated branch. NPC:35 friendship37 and affection−12 committed, each with one manual audit record; NPC:36 inherited values stayed intact. Reopened after reload and saw both values/audit rows. Browser-native clear confirmation stalled automation without committing a clear; rebinding the same retained tab restored access.70b17a4a6 uses core async Popup. Live Clear Log then removed only test NPC:35 audit rows after acknowledgement while preserving37/−12. No native Windows app automation or access-policy workaround.

Back to parent selected original UUIDd11d1a20-1bc7-43ca-b830-8fdbb22c54f8. Both test branches were recycled with recoverable Chat History deletion; no purge. Original chat revision14,21 original component revision/checksum rows and15 original lore-entry revisions/body hashes stayed unchanged against data/stage1d-npc-relationship-baseline.json. quick_check ok/FK0. Original rendered LIVE Tracker expanded; Chat History closed. No model/paid request, original story/memo/lore-body mutation or push. Core134suites1999tests passed on50d51a200; Browser291files1938tests passed on70b17a4a6. Optional ComfyUI remains unavailable. Full branch/provider/swipe/restart/growth acceptance is not inferred from this bounded test.

## 2026-10-30: owning Agent category editor

Backend2867312a5 and browser0247793b0 are local/unpushed. Healthy idle server restart replaced verified PID41100 with PID18392/session84059; five stages ready, webpack6604ms, exact executable/command and sole0.0.0.0:8000 listener verified. ComfyUI8188 remains unavailable. Supported IAB2/tab2 reached the populated chat after reload; no startup error toast. One retained lifecycle fetch error coincided with the intentional restart outage, not a later editor failure.

NPC disable saved as a sparse override, survived reload and was restored. Custom category create allocated NEW_TAG; rename to STAGE1D_TEST, instruction typing/blur and slot addition committed. Reload showed the persisted name, instruction and added slot. Removed the added slot and disposable test category. Live typing exposed a late-refresh draft-loss race;0247793b0 protects drafts, with a regression test and full browser pass. The automation fill-only path did not produce the native change event; final instruction acceptance used actual keyboard typing and blur, then verified reload and SQLite.

Only global-config changed, revision292→300 over eight acknowledged mutations; final checksum equals original b8f6da2f71ec3fe476b438df05286a6421f925c4fd1be131a2d413f99b0f4ebb. All20 campaign component revision/checksum rows remained identical,21 total rows. quick_check ok/FK0. Counts unchanged:6 finalized runs,65 succeeded jobs,1 succeeded utility,0 image jobs. No paid/model request or chat/memo/lore-body edit. Restored closed Modular Repertoire and rendered LIVE Tracker. Full Core132suites1989tests passed on2867312a5; Browser287files1921tests passed on0247793b0. Remaining cross-feature/provider/fault/growth gates stay open.

## 2026-10-30: browser-only panel preferences

Implementation4fb815331 is local/unpushed. User confirmation says startup is clean/no error toasts; the pasted log separately shows unavailable ComfyUI endpoints and colliding manifest timers. This slice removes the shared timer labels rather than claiming the external image service is available.

Supported IAB browser2 had no retained tabs; opened authorized localhost as tab2 without an alternate surface or policy workaround. Fresh startup reached the populated chat and LIVE Tracker. Verified Tracker collapse survived reload, expanded it, selected Raw and verified Raw survived another reload, then restored Rendered. Opened Quick Settings, Modular Repertoire, Terminal/Direct Prompt, Map Evolution and World Progression; selected Map Updater terminal. Reloaded and verified all five drawers stayed open and Map Updater stayed selected. Restored the original State Tracker terminal and closed drawers, verified Agent collapse/expand, then returned to rendered LIVE Tracker. Fresh console warnings/errors were empty, including no manifest timer collision.

Read-only metadata inspection before/after all UI actions found the same21 component revisions/checksums: SHA256355110962760c0093937c88f1efa9b92f4623eece99ff5b8acd24b49aa4f4b61. quick_check passed and foreign-key violations were0. No campaign/configuration mutation, model request, migration, production content deletion or push occurred. Current port8000 owner is PID41100, exact Node executable and server.js command verified; no server restart was needed/performed for this UI-only slice. The process's startup revision is not inferred from its current source checkout.

Full automated evidence: Core131suites1982tests and Browser284files1911tests passed. Private-storage denial, write-only quota failures, malformed stored values, closed field allowlisting and hydration/factory exclusion are automated checks, not separate live browser modes. Remaining Agent module/custom-tag writers, general/rendering facades, provider accounting and the broader acceptance matrix remain open.

## 2026-10-28: relationship owner save, restore and reload

Implementationd1f056a5b is local/unpushed. Restarted only the verified healthy idle Node server PID37712, then deployed as PID37824/session38764 on0.0.0.0:8000. All five initialization stages passed, webpack compiled in6686ms, and exact executable/command/listener ownership was checked. Preflight had6 finalized runs,65 succeeded jobs,1 succeeded utility and no image jobs; quick_check/FK checks passed before and after testing.

The retained IAB browser2/tab1 initially failed through an obsolete browser-control session. Refreshing that tool session and binding the same tab restored access; no new browser or access-control workaround was used. Reload reached the populated chat with no startup errors. Settings search opened the new Relationship Update Method dialog; Cancel performed no write. After deployment, selected Narrator Regex and Apply, then reopened and observed that selection acknowledged. Restored State Tracker Tags, used Reset to built-in, and applied. Read-only SQLite inspection verified the complete normalized global payload checksum returned exactly to the pre-test value f4869d2a0f35ac03fbe9208be2a7d563f9a831ba9557dbc4618c2dec09246ecb, with both relationship overrides absent and global revision290→292. Reloaded, reopened the dialog and verified State Tracker selected with the built-in ±150 instruction, then cancelled and closed settings. The page ended on rendered LIVE Tracker.

The only captured error was a lifecycle fetch interrupted at17:58:11 during the authorized server restart; it did not recur in the subsequent loaded views. No model request, story/memo/lore-body mutation, migration or push occurred. Full Core131suites1982tests and Browser283files1904tests passed. Unloaded-chat writes, lost acknowledgement retries, conflicts, invalid values, overlap, cancellation and late-error suppression are automated evidence, not separate live passes. Remaining panel/rendering facade retirement, provider accounting and the broader live/provider/fault/growth matrix remain open.

## 2026-10-28: live browser access, startup, scoped lore and history review

Supported IAB browser2 exposed no stale tabs on the fresh inventory. Opening the authorized localhost URL through the supported browser API succeeded as tab1; no alternate browser, native-app fallback or policy bypass was used. Backend PID37712/session13356 started at3f46a6724; the browser served the final source committed as7f3320276. No backend behavior changed in this browser-only slice.

The loaded chat and Tracker now appear after startup, resolving the reported Initializing hang in this observed session. The older Chat Load Failed toast was not reproduced, so its original cause is not inferred. Actual fresh console inspection exposed two additional faults: CYOA read the campaign before core message rendering had adopted it, and the lore renderer passed a numeric server timestamp to a string-only HTML escaper. Core printMessages now awaits first-party campaign adoption and cancels obsolete rendering when its view signal aborts. Activity timestamps are formatted at the presentation boundary; malformed values are blank and text remains escaped. Reloading with the fixes produced no new errors; captured console history still contained the older errors from17:36:33–17:36:44, which were not mistaken for new failures.

Observed live checks:

- Repeated reloads reached the populated chat, memo and Tracker; the integrated panel started on Tracker.
- Active lore showed approximately547 tokens and four scoped entries. Pinning Sera Venn exposed Unpin and survived reload. Unpin retained the active entry. The supported pin action clears the previous keyword-triggered flag; this test did not restore that flag or claim byte-identical scope state.
- Deactivation removed Sera and reduced the estimate to approximately410 tokens. Pinning her through the NPC manifest reactivated her, restored approximately547 tokens, and survived another completed reload. She ended active/unpinned, with all four original entries active and no lore body changes.
- Detaching the Agent left Tracker visible and exposed Re-attach. Closing the float reattached it and restored the Tracker tab.
- Tracker Back displayed the prior11:05 memo. Raw view was read-only. Forward returned to LIVE12:05 and a settable memo field. Rendered LIVE was restored without applying a historical snapshot to the database.

Only UI preferences and the described scoped activation intents changed. No messages, memo text or lore bodies were edited or deleted; no paid provider request, migration or push occurred. Post-live SQLite quick_check passed with zero foreign-key violations. Core131suites1981tests and Browser280files1891tests passed. Power controls, other editors, cross-chat/navigation, configured-provider World Progression/Map Evolution, historical/pruned swipe rebuilding and the remaining fault/growth matrix remain open.

## 2026-10-24: explicit scope hydration and scoped active-lore renderer

Commits `1d5558d3d` and `112670ecd` are local/unpushed. The `0t` investigation
found that the store still fetched a scope body from metadata-only history/list.
Its permissive missing-body fallback substituted empty state. Scope hydration now
uses dedicated `/api/worldinfo/scope/get` and rejects wrong-scope, missing or
malformed acknowledgements instead of inventing empty lore. History remains
metadata-only.

The active-key renderer no longer reads getSettings, persists scope snapshots or
uses runtimeState callbacks. A consistent `/scope/view` read returns associated
active/pinned bodies only. World Progression status comes from explicit global,
scheduler and tracker fields. Approximate token totals include unique active,
world and pinned IDs, exclude private MAP sections, and are visibly approximate.
Failed reads show unavailable; missing bodies show incomplete, not a false zero.

Active pills use `/scope/commit` for revisioned, idempotent pin/unpin/deactivate
leaf intents. The server validates membership and pinned-entry rules, retains
unrelated logs/state, bounds receipts and rejects unfinished generation/Companion
work. The client captures the inspected scope/view, keeps failed retry envelopes,
rejects late/foreign acknowledgements and refreshes acknowledged state before
publication. Overlapping clicks are blocked. Scene refresh is injected rather
than fetched through runtime globals. Four obsolete runtime access sites were
removed from the coupling inventory.

Automated evidence: **100 core suites / 1,759 tests passed** and **201 browser
files / 1,432 tests passed**, including actual HTTP scoping/intent checks,
metadata-versus-body hydration, stale/reused intents, foreign IDs, lost-ack retry,
navigation and rendering races, acknowledgement ordering and corrupt-primary
recovery of an acknowledged pin intent. Syntax and whitespace checks pass.

### Deployment and live gate

No application server was running when checked. Verified healthy idle SQLite and
no port-8000 listener, then started production Node PID **35520**, session 33867,
at `112670ecd`. All five storage/runtime initialization stages are ready; webpack
compiled successfully and that exact process is listening on IPv4 port 8000.

Live UI acceptance is **not yet verified**. The existing IAB tab is on a stale
connection-refused `data:` error page. Browser Use URL policy rejected both its
reload and ordinary navigation to the authorized localhost URL before any UI
inspection was possible. No alternate browser, security bypass or raw-HTTP UI
workaround was used. No paid model request or activation mutation was performed
for this live attempt. Pin/unpin/deactivate click-through and reload remain open.

Broader manifest pinning/legacy scope writers and the wider flat-state/runtime
facade retirement, provider accounting and full live/fault/growth gates remain
open. This implementation checkpoint is not Stage 1D completion.

## 2026-10-22: configured-provider turns and reload

- Client source checkpoint: `460ab87a7`. The server process was started at
  `3b6e55367`; backend implementation did not change between these checkpoints.
- Interface: the existing in-app browser at `http://127.0.0.1:8000/`.
- Provider/model: configured Main API, OpenRouter / `google/gemini-3.5-flash-lite`.
- Paid testing and modification of installation data were explicitly authorized.
  No credits were purchased and no billing configuration was changed.

An initial send was rejected before generation because an assigned saved profile
was unavailable. Its draft remained visible. The Connections UI correctly showed
the unavailable ID; no fallback was introduced. For testing, State Tracker was
explicitly set to Main API and its connection setup was applied to the other nine
features through the normal UI. These global test choices remain in place.

Two short Narrator turns were then submitted through the normal Send control:

| Run | Result | Required-job outcome |
| --- | --- | --- |
| `c9d37ff7-6c85-4adc-93cc-1e91a5726299` | Finalized | 13 jobs succeeded, each on its first attempt |
| `6f59b926-8032-4489-bf09-05d9dc2e36fe` | Finalized | 13 jobs succeeded, each on its first attempt |

The browser was reloaded between turns. The acknowledged first reply and its
footer reappeared, the next turn started without a stale/failed barrier, and
console warnings/errors since each successful test checkpoint were empty.

SQLite output inspection distinguishes actual work from successful skips:

- State Tracker executed on both turns and reported no durable memo change.
- Map Updater committed a change on the first turn and a no-op on the second.
- Lorebook Agent was not due on the first turn and committed lore changes on the
  second turn.
- World Progression was disabled; its successful job is not live model coverage.
- Map Evolution recorded a baseline / was not due, not a live evolution pass.

The test chat retained eight distinct message identities after the two turns,
at revision 10. No required job remained pending. SQLite quick_check returned ok
and foreign-key violations were zero. Both live chats had clean projections;
the tested projection matched revision 10. Lore projections and deletion
tombstones were also clear. Ten recycled chats retain dirty flags on their
deleted rows; these are not pending live-chat projections.

Local screenshot artifact: `data/stage1d-provider-verified.png` (not committed).

### Still unproven by this checkpoint

- Smooth per-batch streaming timing; observing generating and final UI is not a
  frame-by-frame streaming measurement.
- Real-provider World Progression, due Evolution, image generation and every
  provider-specific option.
- Live restart during generation, manual failure/waiver paths, historical/pruned
  variants and comprehensive cross-feature corruption/growth acceptance.
- Native prompt-source pending-save barriers were still missing at this earlier
  checkpoint. The implementation and live check below supersede that limitation.

The broader flat-state/read-facade and runtime-controller retirement also remains
open. Existing automated tests do not replace these remaining live requirements.

## 2026-10-22: native prompt-source save barrier

Core now registers its native settings scheduler as a required source barrier.
Profile resolution and new Narrator, manual-agent and utility requests await
scheduled edits and the revisioned native write queue. No pending native edit
means no extra settings snapshot/save. Existing server-owned runs/retries retain
their frozen inputs rather than adopting later browser edits.

The scheduler coalesces changes during an acknowledgement wait, serializes
concurrent flushes and retains save failures as a generation blocker. The queue
also waits for a new immediate drain started as a prior drain settles, and cannot
report a failed unacknowledged write as clean. Request envelopes are detached
before waiting; navigation during the barrier cannot redirect dispatch.

### Live observation

The current persona description was edited through Persona Management to include
`NATIVE-BARRIER-20261022`, then Send was clicked immediately without waiting for
the native debounce. The short Narrator turn queued successfully.

- Run: `04b354d4-793e-4a00-afc4-6dac5b867d28`.
- Native revision before the edit: **659**.
- Native revision at queueing and initial post-turn inspection: **660**.
- Frozen prompt `nativeSettingsRevision`: **660**, containing the marker.
- Finalized; all 13 jobs succeeded on their first attempt, no required pending
  work remained, and client warnings/errors for the test interval were empty.
- A subsequent reload retained the committed reply and started cleanly with the
  final queue-drain implementation. Native revision after reload was 663; this
  is separate from the observed single save for the edit-and-send sequence.
- SQLite quick_check returned ok and foreign-key violations were zero.

The persona description edit remains in place under the disposable-data testing
authorization. Local screenshot: `data/stage1d-native-source-verified.png`.
The earlier provider/fault/growth limitations still apply; this is not completion
of Stage 1D.

Final automated verification: core Jest **98 suites / 1,738 tests passed**;
Multihog Vitest **198 files / 1,396 tests passed**. Changed runtime modules pass
Node syntax checks, and the patch passes whitespace validation.

## 2026-10-22: acknowledged Lorebook activity controller

The activity controller no longer reads the mutable settings facade or runtime
globals. Its cadence display reads only the owning global, campaign-config and
scheduler fields for the loaded immutable chat. Global-only startup performs no
campaign read. Router rendering and manifest refresh are injected explicitly.

Active-key collapse is now read/written solely through the existing browser-local
UI key, including subsequent router renders. It is no longer hydrated into the
settings facade or supplied as a factory configuration field.

History controls serialize clicks, reject stale-view history publication, catch
redo failures, and unlock a newly loaded view when an old mutation finishes.
Refresh failures always clear the spinner and restore the control.

Live IAB checks: reload, open Lorebook Agent, expand keys, refresh, collapse keys,
reload and reopen. The collapse choice survived, cadence/history controls
rendered, and warnings/errors since the first reload were empty. No paid request
or lore history mutation was needed for this UI checkpoint. Screenshot:
`data/stage1d-agent-activity-verified.png`.

This does not verify the legacy lore history mutation transport as revisioned or
idempotent. That server/client contract, remaining router-view state coupling,
broader facade retirement and the earlier live/fault/growth gates remain open.

Final verification: full core **98 suites / 1,738 tests passed**, full browser
**199 files / 1,406 tests passed**; changed runtime modules pass syntax checks
and the patch passes whitespace validation.

## 2026-10-22: revisioned first-party lore history

Implementation commits: `74dfced7e` and `040f34960` (local/unpushed).

History list requires an explicit scope and returns an opaque inspected revision
covering the history cursor, scope revision and attached-book revisions. Undo,
redo and clear require that revision and a mutation ID. Stale/unrevisioned writes
fail closed; retries return the stored receipt rather than advancing again.
Receipts contain compact history metadata, not scope logs or lore payloads.

The transaction validates affected entry/book pictures and changed scope leaves.
Independent later scope fields survive. Deleting an entry removes its references;
the cleanup leaves are retained for redo. A changed affected leaf, unrelated new
entry in a book about to be removed, foreign book association, unfinished required
jobs or unfinished Companion work rejects the operation. Projection replacement
and deletion failures reconcile through idempotent retries. History expansion
cannot exceed the existing 16 MB per-user undo budget.

The panel imports the owning controller directly. Old router wrappers and
unrevisioned repository undo/redo/clear methods are deleted. Inspections capture
immutable chat/scope/view identity, drain owned writes, retain a failed request's
exact retry envelope and adopt acknowledged component state through the store.
Global-only startup does not request history or log a false load warning.

### Live evidence

- Deployed `040f34960`, production Node server PID 31640, after validating the
  previous server identity, healthy database and idle jobs before restarting.
- The first attempted undo of older history 27 correctly rejected: that pass
  changed the keyword pool and a later scan changed the same field. No history
  cursor or scope revision was advanced by the rejected request.
- A fresh authorized real-provider manual Lorebook Agent pass, run
  `4362ae6c-029a-43ea-b16c-a07f7c10b029`, finalized with one succeeded job and one
  attempt. It created history 28 and changed activation, not a new chat turn.
- UI undo displayed `[-1]` and NPC activation changed 2/3 to 3/3. UI redo displayed
  `[LIVE]` and restored 2/3. Scope revisions were 13 → 14 → 15; history 28 is
  applied again. The two stored history receipts are 1,097 and 1,096 bytes.
- Final-build startup and the successful pass/undo/redo interval have no console
  warnings/errors. SQLite quick_check is ok, foreign-key violations are zero and
  lore projections are clean. Chat messages were not changed by this test.
- Reload after redo reopened the same campaign at `[LIVE]`, NPC activation 2/3,
  with redo disabled and no new console warnings/errors.
- Screenshots: `data/stage1d-lore-undo-verified.png` and
  `data/stage1d-lore-redo-verified.png` (local artifacts, not committed).

The legacy active-key renderer still displays `0t` despite four authoritative
active IDs. Catalog counts and history acknowledgements reflect SQLite correctly;
the remaining router-view read-facade cutover must fix that separate rendering
gap. This checkpoint does not close the broader provider/fault/growth or Stage 1D
acceptance gates.

Final automated verification: core **99 suites / 1,753 tests passed**, browser
**200 files / 1,417 tests passed**, plus the affected repository/manual/world
history fixtures rerun through the sole revisioned intent protocol. Coverage
includes stale races, lost-ack retry identity, pre-commit rollback, failed
projection publication/deletion and corrupt-primary recovery of acknowledged
undo and its receipt. Syntax/whitespace checks pass.
## 2026-10-24 — captured manifest pin actions (automated only)

Correction: deletion commit `0e43227ca` initially failed three stale source-fragment
assertions (1,445 passed / 3 failed); its full-pass statement below was premature.
The focused 25 checks had passed. Follow-up verification must supersede it.

Final follow-up: the three assertions now target the live scoped catalog or
enforce browser scanner absence. Complete browser suite: **203 files / 1,448
passed**. Added disposable SQL-trigger rollback and corrupt-primary recovery
fixtures for log clear: **2 affected core suites / 43 tests passed**. They prove
failed writes leave no receipt/state change, exact-intent retry succeeds, and
acknowledged clearing plus its receipt replays while pins survive. The preceding
full core100 / 1,760 run predates these two added tests. Production was untouched.

Dead-code follow-on: repository-wide production search confirmed the old browser
keyword scanner has no callers. Removed its shadow activation/expiry/overflow
implementation and stale transient display comment. Source tests now enforce
its absence and durable server dispatch, instead of asserting unused code.
The server keyword executor and selected-variant effect behavior are unchanged.
Full browser203 / 1,448 passes; preceding core100 / 1,760 remains applicable to
the unchanged backend. Remaining entry/map/book scope writers are not retired.

Log-clear follow-on: the panel no longer writes a settings-derived scope
snapshot. `clear-log` is a revisioned/idempotent server leaf intent with bounded
receipts and existing recovery/busy-work guards; activation, pins and other
scope fields survive. Empty logs do not advance scope revision or create undo
passes. The control awaits acknowledgement, catches refresh failures and cannot
publish into a detached view. Full core100 / 1,760 and browser203 / 1,448 pass.
The initial restricted HTTP-fixture run failed on sandbox EACCES/EPERM; the full
authorized core run passed. Running server has not been restarted for this
backend addition; no live UI claim, paid call or production mutation was made.

Follow-on router ownership cleanup removes the shared runtime render callback.
The panel returns its renderer directly; chat loading receives it by injection,
and committed-state refresh uses the entry point's current panel controller.
All ten remaining callback inventory sites were removed. Full browser suite:
202 files / 1,442 tests passed. No backend changes; core 100 / 1,759 remains the
preceding full run. This adds no live UI claim and does not fix the as-yet
unidentified startup exception.

Tree and NPC-card pin buttons now share a captured chat/scope/revision intent,
not a mutable settings snapshot. Display spreads preserve the private ownership
stamp; JSON exports do not. Unowned or detached rows reject before dispatch.
Lost-ack retries preserve the envelope, overlapping clicks are disabled, and
acknowledgement plus view refresh precede success feedback. No row is changed
optimistically. Typed router refresh failures cannot produce a success toast.

Full core: 100 suites / 1,759 tests passed. Full browser: 202 files / 1,441 tests
passed. Coverage includes inactive-entry pinning, navigation during dispatch and
refresh, retry identity, export stamp exclusion and active-view isolation.
No production-content mutation or paid call was made. Live click-through remains
unverified: Browser Use refused access under its URL policy. A newly reported
startup Chat Load Failed toast is awaiting the underlying console exception;
the generic toast alone does not establish its cause or a loss of stored data.

# 2026-10-31 — Server prompt inspection and branch provenance

Implementation85362e4c1 and browser follow-up d1c47468e, local/unpushed.
Backend PID27800/session76039; five startup stages ready, webpack6171ms,
sole0.0.0.0:8000 listener. Final browser-only reload loads the parent chat's
10 messages with no error toast; sampled settled error/warning logs empty.

- Latest reply: native Prompt opens immutable server evidence for
  run9d6e8053-efda-4201-a60c-91f9f20059ed, initial composed messages,
  managed-main/persona/memo/lore contributions and committed tool transcript0.
  Reference10086 cl100k_base tokens explicitly excludes framing/tools/media.
- Previous reply comparison: explicit no-retained-prompt message; no fabricated
  reconstruction or successful diff claim.
- Branch0adb92dc-e6c8-41ed-b5de-c7d0c8c56a63: new variant UUID, same originating
  run evidence, source-parent UUID displayed. Returned to parent and recoverably
  recycled test branch; row removed from history and deleted_at verified.
- Final reload: original variant's native Prompt action works after renderer
  rebinding. A floating Tracker occluded early click attempts; exposing it
  resolved access. No event-delegation root-cause claim.
- Integrity: all39 baseline component revisions/checksums and36 lore entry
  revisions/content hashes unchanged; quick_check ok/FK0. No paid call.

Full Core137suites2016tests(session68313); Browser297files1961tests(session96953),
zero failures. An intermediate missed retired cache import broke startup and
was fixed; source architecture tests now cover bundled consumers. Provider
round framing, physical retired-IndexedDB deletion and final cross-feature
acceptance remain open. Optional ComfyUI discovery500s are not resolved here.

# 2026-10-31 — Scoped narrative commands and durable manual dice

Implementation86bd15d03/d427bcdd8; live persistence fix e888ffa1b, local/unpushed.
Core137suites2016tests(session62057) passed shared math changes; final
Browser300files1976tests(session91377) passed browser command/append follow-ups.
Backend PID18380/session27136, five stages ready, webpack5505ms, listening8000.

Isolated branch1469c026-3b25-4016-94bb-98685adcff34 exposed an inherited bug:
manual /roll1d1 rendered a result without saving it (11rendered/10SQLite rows,
revision1). e888ffa1b commits a single immutable message row before rendering.
Repeated /roll1d1 persisted UUID752bfc9c-ddaa-480a-b8a5-5d120db3d4b2,
revision2/11rows, and survived reload. Returned to original10message parent and
recoverably recycled the test branch (deleted_at1793412517935,revision3).
No paid call. All39 baseline component revisions/checksums and36 lore revision/
body hashes unchanged; quick_check ok/FK0. No final error toast or sampled
warning/error log. Tool handle recovery used the same IAB2/tab2, no policy bypass.
Dialog-navigation and uncertain-acknowledgement behavior is automated evidence;
not a claim of exhaustive live race/provider acceptance.

# 2026-10-31 — Wizard queue and facade-free routing

fc16f7cf6, local/unpushed. Core137/2016(session5492) and Browser302/1985
(session13264), zero failures. Backend still PID18380/session27136/d427bcdd8;
browser-only changes reloaded without restart.

- Wizard import Review rendered a private draft without catalog approval.
  Lookback10→0→10 used acknowledged leaves, global311→312→313; restored
  exact checksum b8f6da2f71ec3fe476b438df05286a6421f925c4fd1be131a2d413f99b0f4ebb.
  Cancelled review. External-change approval rejection is automated evidence.
- Branch9bd18ea1-69c1-4f15-8c32-839dd5abf6e2: Narrator
  run2381e9c5-8d0f-486d-b420-fd252fe12f89 finalized via OpenRouter/
  google/gemini-3.5-flash-lite; reply/footer and12messages survived reload.
  Required jobs succeeded first attempt. Lore/Evolution not due, World disabled;
  those provider gates remain open. Tracker had no skip marker.
- Regular Update dispatched manual Tracker rundf62501b-2271-4350-86b6-3c40a9312202,
  same provider/model, succeeded attempt1 without skip. Core routing uses exact
  connection views rather than the removed settings facade.
- Parent restored/10messages; branch recoverably recycled,
  deleted_at1793468326154/revision4. All39 baseline component payload hashes,
  original campaign revisions and36 lore revisions/body hashes unchanged.
  quick_check ok/FK0. Final dialogs/toasts0, sampled warning/error logs empty.

No original-parent generation, push, billing change or migration. Internal
compatibility cleanup/callbacks, provider accounting, physical browser-storage
cleanup and final live/provider/fault/growth acceptance remain open.

# 2026-10-31 — Direct managed Main service

a2b5f4c0f, local/unpushed; Browser303files1988tests(session39915), zero failures.
Core137/2016/session5492 predates this browser-only extraction. Live reload on
backend PID18380/session27136/d427bcdd8 reaches original10message chat, no toast;
sampled warning/error logs empty. Native main_prompt_quick_edit_textarea has
readOnly=true,25909characters and Derived from committed title. No paid request,
data edit or backend restart. Custom-mode/template-retry/current-view behavior
is automated evidence; final cross-feature acceptance remains open. Bridge
inventory95→80, runtimeState116 unchanged.


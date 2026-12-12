Done: syncConflict and wantedMerges now accept a merging group whose sync_state is wanted (OPEN condition in request-groups-merge.ts), so a sync_conflict report makes the group merge Run wanted. The group stays merging and waiting_for_person is not set. When mergeLanding lands such a Run, syncedTx moves the group to full_test on the merge commit (review_head moved, ci_green_at cleared, sync idle), so the merge is not offered until ci_green. A failed Run keeps the existing failTx lead hand-off. Working-group behaviour is unchanged (existing tests pass).
Not done: no server or CLI change. The Queue's repeated sync job while the Run is wanted/running hits the no-op path of mergeWantedTx.
Review note: request-groups-merge.ts is exactly 400 lines.

## Test files
packages/store/test/request-groups-merge-sync.test.ts

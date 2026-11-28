
UPDATE deliveries SET retired_at = CAST(strftime('%s','now') AS INTEGER) * 1000, retired_reason='access_revoked',
   updated_at = CAST(strftime('%s','now') AS INTEGER) * 1000
 WHERE retired_at IS NULL AND state IN ('pending','delivered','read')
   AND EXISTS (SELECT 1 FROM messages m JOIN groups g ON g.id = m.chat_id AND m.chat_kind = 'group'
     WHERE m.id = deliveries.message_id AND g.history = 'from_join'
       AND (EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id
                      AND gm.principal_id = deliveries.recipient_id AND gm.left_at IS NULL AND m.seq <= gm.joined_seq)
            OR EXISTS (SELECT 1 FROM ownership o JOIN principals op ON op.account_id = o.owner_account_id
                         JOIN group_members ogm ON ogm.principal_id = op.id AND ogm.group_id = g.id
                           AND ogm.left_at IS NULL
                       WHERE o.agent_id = deliveries.recipient_id AND o.until IS NULL AND m.seq <= ogm.joined_seq)));

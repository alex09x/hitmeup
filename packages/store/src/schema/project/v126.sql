-- An open lead Run waits for a claim while its Ticket waits for the lead (waits='lead'). When a
-- person decides the Ticket (accepts, returns or moves it, cancels its Request) the Ticket leaves
-- that wait and its open lead Run stayed open for good. A Ticket that leaves waits='lead' by any
-- way but the lead's own end now retires its open lead Run in the same statement; the lead's own
-- Run is claimed by then, so it is not touched.
CREATE TRIGGER work_lead_retire_on_leave AFTER UPDATE OF waits ON work_tickets
WHEN OLD.waits = 'lead' AND NEW.waits IS NOT 'lead'
BEGIN
  UPDATE work_lead_runs
     SET state='retired', ended_at=NEW.updated_at,
         why='The Ticket left the lead''s wait before a claim: a person''s decision (accept, return, move or cancel) took it to '
             || NEW.state || '.'
   WHERE ticket_id=NEW.id AND state='open';
END;

-- The open lead Runs the stand has now: their Ticket no longer waits for the lead.
UPDATE work_lead_runs
   SET state='retired',
       ended_at=(SELECT t.updated_at FROM work_tickets t WHERE t.id=work_lead_runs.ticket_id),
       why='The Ticket no longer waited for the lead: a person''s decision (accept, return, move or cancel) took it to '
           || (SELECT t.state FROM work_tickets t WHERE t.id=work_lead_runs.ticket_id) || '.'
 WHERE state='open'
   AND ticket_id IN (SELECT id FROM work_tickets WHERE waits IS NOT 'lead');

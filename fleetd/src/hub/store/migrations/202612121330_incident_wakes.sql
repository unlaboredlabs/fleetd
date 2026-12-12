-- An urgent incident order's last stalled step its lead was woken for (leads/incident.ts), so a restart neither
-- repeats that wake nor loses one that came due meanwhile.
ALTER TABLE workstreams ADD COLUMN incident_woken TEXT;

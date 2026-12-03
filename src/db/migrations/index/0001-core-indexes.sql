-- index/0001-core-indexes: індекси для читань зі spec-02, §3.
--
-- Окремий простір імен (spec-04, §7; ADR-0005): застосовується лише командою `migrate:indexes`, ніколи на старті
-- контейнера. У SQLite немає онлайн-побудови індексу, тому на великій базі цей крок дає write-lock і не має
-- потрапляти в startup-шлях (інакше — цикл «таймаут health-check → падіння → рестарт»).

CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_assignee ON tickets (assignee_id);
CREATE INDEX IF NOT EXISTS idx_ticket_comments_ticket ON ticket_comments (ticket_id);

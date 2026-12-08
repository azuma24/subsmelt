/**
 * Every playlist SubSmelt has stored videos for. follow holds the follow's
 * settings as JSON, and is NULL once unfollowed: the row stays, because the
 * videos it downloaded keep pointing at it. db.ts creates it for the app, and
 * the YouTube store for a database of its own.
 */
export const PLAYLISTS_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS youtube_playlists (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    position INTEGER NOT NULL,
    follow TEXT
  )`;

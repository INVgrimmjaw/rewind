-- Throwaway databases for replays, one per worker. A worker claims a free one
-- with an advisory lock. Keep the list in step with rewind.yaml.
CREATE ROLE replay LOGIN PASSWORD 'rewind-local';
CREATE DATABASE replay_1 OWNER replay;
CREATE DATABASE replay_2 OWNER replay;
CREATE DATABASE replay_3 OWNER replay;
CREATE DATABASE replay_4 OWNER replay;
CREATE DATABASE replay_5 OWNER replay;
CREATE DATABASE replay_6 OWNER replay;
CREATE DATABASE replay_7 OWNER replay;
CREATE DATABASE replay_8 OWNER replay;

-- A repo's train: its Changes in the queued, testing and merging states (hub/train/records.ts `inTrain`), read once per
-- bot by agents_list, orders_board and hub_info. changes_by_repo has no state, so each read walked every Change the
-- repo ever merged (thousands) to keep the few still in the train.
CREATE INDEX changes_in_train ON changes (repo, state, train_order, n);

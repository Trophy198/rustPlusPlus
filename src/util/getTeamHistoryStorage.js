const TeamHistoryStorage = require('./TeamHistoryStorage');

let teamHistoryStorage = null;

module.exports = () => {
    if (teamHistoryStorage === null) {
        teamHistoryStorage = new TeamHistoryStorage();
    }

    return teamHistoryStorage;
};

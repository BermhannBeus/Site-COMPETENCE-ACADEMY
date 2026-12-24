'use strict';

function isAssignmentApplicableToStudent(moduleProgress, task) {
    if (moduleProgress?.status === 'reussi' && !moduleProgress.passedAt) return false;
    if (!moduleProgress?.passedAt || !task?.createdAt) return true;
    const passedAt = new Date(moduleProgress.passedAt);
    const createdAt = new Date(task.createdAt);
    return !Number.isFinite(passedAt.getTime())
        || !Number.isFinite(createdAt.getTime())
        || createdAt.getTime() <= passedAt.getTime();
}

function hasModuleAssignmentsApproved(moduleProgress, tasks, latestStatusByTaskId) {
    return tasks.every((task) => (
        !isAssignmentApplicableToStudent(moduleProgress, task)
        || latestStatusByTaskId.get(String(task._id)) === 'approuve'
    ));
}

function canResubmitHomework(latestStatus) {
    return !latestStatus || latestStatus === 'refuse';
}

module.exports = {
    canResubmitHomework,
    hasModuleAssignmentsApproved,
    isAssignmentApplicableToStudent
};

import { history } from 'services';

export const epicDependencies = { history };

export type EpicDependencies = typeof epicDependencies;

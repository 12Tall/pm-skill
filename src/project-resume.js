import { ProjectStore } from "./project-store.js";

export function projectResume(projectDir) {
  const store = new ProjectStore(projectDir);
  try {
    const info = store.info();
    const brief = store.brief();
    const progress = store.progress();
    return {
      project: info,
      brief,
      progress,
    };
  } finally {
    store.close();
  }
}

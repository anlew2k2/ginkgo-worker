// Should a test run Git, it gets an isolated configuration and an explicit identity.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Ginkgo Test";
process.env.GIT_AUTHOR_EMAIL = "test@ginkgo.invalid";
process.env.GIT_COMMITTER_NAME = "Ginkgo Test";
process.env.GIT_COMMITTER_EMAIL = "test@ginkgo.invalid";

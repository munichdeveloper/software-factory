**Maven toolchain in coding runs**

Coding and ops runs in a repository with a `pom.xml` need `java` and `mvn`. Before the agent starts, the `code` job of
the coding executor workflow (`temporal-coding-executor.yml`, steps for repositories with `target/pom.xml`) prepares them (it first checks out the Factory at `factory-ref` for the bundle, only when `target/pom.xml` exists):

1. `factory.cjs maven-toolchain` reads the JDK from the pom: `maven.compiler.release`, else `java.version` (then
   `maven.compiler.source` / `target`), rounded up to a supported JDK (17, 21, 25; `1.8` and 11 give 17). Without a
   readable version (none, or a `${…}` placeholder) it is 21.
2. `actions/setup-java` installs that Temurin JDK.
3. If the runner has no `mvn`, the pinned, checksum-verified Maven 3.9.9 is downloaded (the same fallback as the
   validator, #738) and put on `PATH`.
4. `factory.cjs verify-maven-toolchain` runs `java -version` and `mvn -version`. If one fails, the job ends with
   **`MAVEN_TOOLCHAIN_UNAVAILABLE`** (`::error::` annotation naming the missing tool). That is an infrastructure
   failure of the run, not a task result: the agent never starts, so the task is not set to `blocked` as "not
   verifiable". Look at the runner and rerun.

Only Maven is covered; Gradle and npm repositories are unchanged.

Limits: only the `pom.xml` in the repository root is read. A version that stands only in a parent POM or in the
`maven-compiler-plugin` configuration is not seen (JDK 21 then); a repository whose `pom.xml` is in a subdirectory is
not treated as a Maven repository. Set `maven.compiler.release` or `java.version` in the root pom, or `javaVersion` in
the validation plan.

Release order: `maven-toolchain` and `verify-maven-toolchain` are commands of `bundle/factory.cjs`, which only a
release rebuilds. The workflow runs the bundle of the `factory-ref` it is called with, so the workflow change and the
rebuilt bundle must ship in the same release; a `factory-ref` with the new workflow but an older bundle fails in the
detection step with "Supported commands".

**Why runs differed (n8n-instance-manager-premium #143 against controla #286)**

The runs did not differ in the agent or the repository, but in the runner. `ubuntu-latest` (GitHub-hosted) ships
JDKs and Maven; the Factory's runner pool (`SF_RUNNER=sf-self-hosted`) does not. Until #738 only the validator
job installed Maven when it was missing, and neither job installed a JDK on the pool unless the validation plan
named `javaVersion`. The coding job did nothing: on a pool runner the agent found "no mvn, no java" (#122, #143),
on a GitHub runner it found JDK 21 and Maven (controla #286, 16.12.). #727, #736 and #738/#739 fixed registry access
and the validator, not the coding job, so #143 hit it again. (The run logs of those runs are not available to this
change; the cause follows from the pool image and from the workflows, where only the validator had the Maven fallback.)

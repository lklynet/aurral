// Sum macOS physical footprint for the client and its child processes.
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

int main(int argc, char **argv) {
    uint64_t bytes = 0;
    for (int i = 1; i < argc; i++) {
        struct rusage_info_v4 usage;
        if (proc_pid_rusage(atoi(argv[i]), RUSAGE_INFO_V4, (rusage_info_t *)&usage)) {
            perror("proc_pid_rusage");
            return 1;
        }
        bytes += usage.ri_phys_footprint;
    }
    printf("%llu\n", bytes);
    return 0;
}

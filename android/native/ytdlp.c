// yt-dlp is a Python zip app. Android only runs programs that ship inside the
// app as native libraries, so the zip is appended to this launcher, which hands
// the whole file to Python. The file is both a program and a readable zip.
#include <stdlib.h>
#include <unistd.h>

int main(int argc, char **argv) {
  char self[4096];
  ssize_t length = readlink("/proc/self/exe", self, sizeof(self) - 1);
  char **args = calloc(argc + 2, sizeof(char *));
  if (length < 0 || !args) return 126;
  self[length] = 0;
  args[0] = "python3";
  args[1] = self;
  for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
  execvp(args[0], args);
  return 127;
}

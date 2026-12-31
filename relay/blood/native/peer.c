/* Blood's sockets don't say who connected or turn off Nagle's delay, so ask the system. */
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <stdint.h>
#include <string.h>
#include <sys/socket.h>

/* Sends small writes at once, as Node does. Writes the IP address at the other end of `fd` as text and returns its length. */
uint64_t relay_peer(int32_t fd, uint8_t *out, uint64_t cap) {
    int on = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &on, sizeof on);
    struct sockaddr_storage a;
    socklen_t n = sizeof a;
    if (getpeername(fd, (struct sockaddr *)&a, &n) != 0) return 0;
    const void *ip = a.ss_family == AF_INET6 ? (void *)&((struct sockaddr_in6 *)&a)->sin6_addr
                                             : (void *)&((struct sockaddr_in *)&a)->sin_addr;
    return inet_ntop(a.ss_family, ip, (char *)out, (socklen_t)cap) ? strlen((char *)out) : 0;
}
